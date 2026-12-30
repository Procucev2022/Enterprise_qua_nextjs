describe('d1Bridge', () => {
  const originalCfEnv = globalThis.__CF_ENV__;
  const originalWaitUntil = globalThis.__CF_WAIT_UNTIL__;

  afterEach(() => {
    jest.resetModules();
    globalThis.__CF_ENV__ = originalCfEnv;
    globalThis.__CF_WAIT_UNTIL__ = originalWaitUntil;
  });

  describe('getD1Binding', () => {
    it('returns null when globalThis.__CF_ENV__ was never set (Node/Render)', () => {
      delete globalThis.__CF_ENV__;
      const { getD1Binding } = require('../src/db/d1Bridge');
      expect(getD1Binding()).toBeNull();
    });

    // worker.mjs is the only real ESM file in the backend, and it's the only
    // place that can do `import { env } from 'cloudflare:workers'` — a
    // require() of that specifier anywhere else throws "Dynamic require of
    // 'cloudflare:workers' is not supported" under the Workers bundler. So
    // worker.mjs stashes it on globalThis.__CF_ENV__ once at module load, and
    // this file reads that back instead of importing/requiring the
    // cloudflare: specifier itself.
    it('returns env.DB when worker.mjs has stashed the binding on globalThis', () => {
      const fakeDb = { prepare: jest.fn() };
      globalThis.__CF_ENV__ = { DB: fakeDb };
      const { getD1Binding } = require('../src/db/d1Bridge');
      expect(getD1Binding()).toBe(fakeDb);
    });

    it('returns null when globalThis.__CF_ENV__ is set but has no DB binding', () => {
      globalThis.__CF_ENV__ = {};
      const { getD1Binding } = require('../src/db/d1Bridge');
      expect(getD1Binding()).toBeNull();
    });
  });

  describe('getD1Binding with D1_READ_REPLICATION_ENABLED', () => {
    const originalSetting = process.env.D1_READ_REPLICATION_ENABLED;

    afterEach(() => {
      if (originalSetting === undefined) {
        delete process.env.D1_READ_REPLICATION_ENABLED;
      } else {
        process.env.D1_READ_REPLICATION_ENABLED = originalSetting;
      }
    });

    function loadInRequest() {
      const { getD1Binding } = require('../src/db/d1Bridge');
      const { createRequestContext, runWithRequestContext } = require('../src/services/requestContext');
      const inRequest = (callback) =>
        runWithRequestContext(createRequestContext({ requestId: 'req-session', method: 'GET', path: '/api/rfqs' }), callback);
      return { getD1Binding, inRequest };
    }

    it('gives each request one session whose first query goes to the primary', () => {
      process.env.D1_READ_REPLICATION_ENABLED = ' True ';
      const sessions = [{ prepare: jest.fn(), batch: jest.fn() }, { prepare: jest.fn(), batch: jest.fn() }];
      const fakeDb = { prepare: jest.fn(), withSession: jest.fn().mockReturnValueOnce(sessions[0]).mockReturnValueOnce(sessions[1]) };
      globalThis.__CF_ENV__ = { DB: fakeDb };
      const { getD1Binding, inRequest } = loadInRequest();

      inRequest(() => {
        expect(getD1Binding()).toBe(sessions[0]);
        expect(getD1Binding()).toBe(sessions[0]);
      });
      inRequest(() => expect(getD1Binding()).toBe(sessions[1]));

      expect(fakeDb.withSession).toHaveBeenCalledTimes(2);
      expect(fakeDb.withSession).toHaveBeenNthCalledWith(1, 'first-primary');
      expect(fakeDb.withSession).toHaveBeenNthCalledWith(2, 'first-primary');
    });

    it('keeps the plain binding outside a request, while the setting is off, and without the Sessions API', () => {
      const fakeDb = { prepare: jest.fn(), withSession: jest.fn() };
      globalThis.__CF_ENV__ = { DB: fakeDb };
      const { getD1Binding, inRequest } = loadInRequest();

      process.env.D1_READ_REPLICATION_ENABLED = 'true';
      // Cron ticks and other work outside a request keep reading the primary.
      expect(getD1Binding()).toBe(fakeDb);

      for (const setting of [undefined, '', 'false', '1']) {
        if (setting === undefined) delete process.env.D1_READ_REPLICATION_ENABLED;
        else process.env.D1_READ_REPLICATION_ENABLED = setting;
        inRequest(() => expect(getD1Binding()).toBe(fakeDb));
      }
      expect(fakeDb.withSession).not.toHaveBeenCalled();

      process.env.D1_READ_REPLICATION_ENABLED = 'true';
      const bindingWithoutSessions = { prepare: jest.fn() };
      globalThis.__CF_ENV__ = { DB: bindingWithoutSessions };
      inRequest(() => expect(getD1Binding()).toBe(bindingWithoutSessions));
    });

    it('uses the plain binding for the whole request, and warns once, when a session cannot be started', () => {
      process.env.D1_READ_REPLICATION_ENABLED = 'true';
      const failure = new Error('sessions unavailable');
      const fakeDb = { prepare: jest.fn(), withSession: jest.fn(() => { throw failure; }) };
      globalThis.__CF_ENV__ = { DB: fakeDb };
      const { getD1Binding, inRequest } = loadInRequest();
      const { logger } = require('../src/services/loggerService');
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      inRequest(() => {
        expect(getD1Binding()).toBe(fakeDb);
        expect(getD1Binding()).toBe(fakeDb);
      });

      expect(fakeDb.withSession).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('D1 session could not be started'),
        expect.objectContaining({ error: failure, requestId: 'req-session' }),
        'D1_SESSION'
      );
      warnSpy.mockRestore();
    });
  });

  describe('getWaitUntil', () => {
    it('returns null when globalThis.__CF_WAIT_UNTIL__ was never set (Node/Render)', () => {
      delete globalThis.__CF_WAIT_UNTIL__;
      const { getWaitUntil } = require('../src/db/d1Bridge');
      expect(getWaitUntil()).toBeNull();
    });

    // Same reasoning as getD1Binding: worker.mjs is the only file that can
    // `import { waitUntil } from 'cloudflare:workers'`, so it stashes the
    // function on globalThis for this file to read back.
    it('returns the stashed waitUntil function when worker.mjs has set it', () => {
      const fakeWaitUntil = jest.fn();
      globalThis.__CF_WAIT_UNTIL__ = fakeWaitUntil;
      const { getWaitUntil } = require('../src/db/d1Bridge');
      expect(getWaitUntil()).toBe(fakeWaitUntil);
    });
  });

  describe('toD1Sql', () => {
    it('converts Postgres $-placeholders to D1 ? placeholders', () => {
      const { toD1Sql } = require('../src/db/d1Bridge');
      expect(toD1Sql('select * from t where a = $1 and b = $2')).toBe(
        'select * from t where a = ? and b = ?'
      );
    });

    it('leaves a query with no placeholders unchanged', () => {
      const { toD1Sql } = require('../src/db/d1Bridge');
      expect(toD1Sql('select * from t')).toBe('select * from t');
    });

    it('converts now() to CURRENT_TIMESTAMP and strips ::type casts for SQLite D1 compatibility', () => {
      const { toD1Sql } = require('../src/db/d1Bridge');
      expect(toD1Sql('update t set a = $1::jsonb, b = now() where id = $2')).toBe(
        'update t set a = ?, b = CURRENT_TIMESTAMP where id = ?'
      );
    });
  });

  describe('queryD1', () => {
    it('binds params and returns rows from D1 .all()', async () => {
      const all = jest.fn().mockResolvedValue({
        results: [{ id: 1 }],
        meta: {
          rows_read: 12,
          rows_written: 1,
          duration: 3,
          size_after: 4096,
          served_by_region: 'ENAM',
          served_by_primary: false,
          served_by_colo: 'IAD',
        },
      });
      const bind = jest.fn().mockReturnValue({ all });
      const prepare = jest.fn().mockReturnValue({ bind });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      const result = await queryD1(db, 'select * from t where a = $1', ['x']);

      expect(prepare).toHaveBeenCalledWith('select * from t where a = ?');
      expect(bind).toHaveBeenCalledWith('x');
      expect(result).toEqual({
        rows: [{ id: 1 }],
        rowCount: undefined,
        meta: {
          rowsRead: 12,
          rowsWritten: 1,
          durationMs: 3,
          sizeAfterBytes: 4096,
          servedByRegion: 'ENAM',
          servedByPrimary: false,
          servedByColo: 'IAD',
        },
      });
    });

    // Found live against the deployed Worker: the Invite Vendors "All
    // Vendors" search hit "D1_ERROR: Wrong number of parameter bindings for
    // SQL query." getVendorsPageFromDB's search condition references $1
    // four times (one value, four ILIKE/LIKE clauses) — valid Postgres, but
    // toD1Sql's blind text replace turns each of those four $1s into a
    // separate ? placeholder while only one value was ever bound for them.
    it('expands a value referenced by the same $n more than once to one bound value per occurrence', async () => {
      const all = jest.fn().mockResolvedValue({ results: [] });
      const bind = jest.fn().mockReturnValue({ all });
      const prepare = jest.fn().mockReturnValue({ bind });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      await queryD1(
        db,
        'select * from vendors where (lower(a) like lower($1) or lower(b) like lower($1)) and c = $2',
        ['%needle%', 'exact']
      );

      expect(prepare).toHaveBeenCalledWith(
        'select * from vendors where (lower(a) like lower(?) or lower(b) like lower(?)) and c = ?'
      );
      // $1 appears twice, so its value is bound twice, in occurrence order,
      // then $2's value once — three ? placeholders, three bound values.
      expect(bind).toHaveBeenCalledWith('%needle%', '%needle%', 'exact');
    });

    it('skips bind() when there are no params', async () => {
      const all = jest.fn().mockResolvedValue({ results: [] });
      const prepare = jest.fn().mockReturnValue({ all });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      const result = await queryD1(db, 'select * from t');

      expect(all).toHaveBeenCalled();
      expect(result).toEqual({ rows: [] });
    });

    it('falls back to an empty rows array and undefined rowCount when D1 returns no meta/results', async () => {
      const all = jest.fn().mockResolvedValue({});
      const prepare = jest.fn().mockReturnValue({ all });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      const result = await queryD1(db, 'select * from t');

      expect(result).toEqual({ rows: [], rowCount: undefined });
    });

    it('reports rowCount from D1 meta.changes for an INSERT/UPDATE/DELETE', async () => {
      const all = jest.fn().mockResolvedValue({ results: [], meta: { changes: 1 } });
      const bind = jest.fn().mockReturnValue({ all });
      const prepare = jest.fn().mockReturnValue({ bind });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      const result = await queryD1(db, 'delete from t where id = $1', ['x']);

      expect(result).toEqual({ rows: [], rowCount: 1 });
    });

    it('binds params directly when query already uses ? placeholders', async () => {
      const all = jest.fn().mockResolvedValue({ results: [{ id: 1 }] });
      const bind = jest.fn().mockReturnValue({ all });
      const prepare = jest.fn().mockReturnValue({ bind });
      const db = { prepare };

      const { queryD1, expandD1Params } = require('../src/db/d1Bridge');
      expect(expandD1Params('select * from t where id = ?', ['abc'])).toEqual(['abc']);

      const result = await queryD1(db, 'select * from t where id = ?', ['abc']);
      expect(prepare).toHaveBeenCalledWith('select * from t where id = ?');
      expect(bind).toHaveBeenCalledWith('abc');
      expect(result).toEqual({ rows: [{ id: 1 }] });
    });

    it('does not retry a D1 overload, so the caller gets the failure at once', async () => {
      const overload = new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window');
      const all = jest.fn().mockRejectedValue(overload);
      const prepare = jest.fn().mockReturnValue({ bind: jest.fn().mockReturnValue({ all }) });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      await expect(queryD1(db, 'insert into t (id) values ($1)', ['x'])).rejects.toBe(overload);
      expect(all).toHaveBeenCalledTimes(1);
      expect(overload.d1Attempts).toBe(1);
    });

    it('retries a transient D1 error that is not an overload and returns the next result', async () => {
      const all = jest.fn()
        .mockRejectedValueOnce(new Error('D1 storage temporarily unavailable'))
        .mockResolvedValueOnce({ results: [{ id: 42 }] });
      const prepare = jest.fn().mockReturnValue({ all });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      const result = await queryD1(db, 'select * from t');
      expect(all).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ rows: [{ id: 42 }] });
    });

    it('throws immediately on non-retryable error without retrying', async () => {
      const all = jest.fn().mockRejectedValueOnce(new Error('syntax error near unexpected token'));
      const prepare = jest.fn().mockReturnValue({ all });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      await expect(queryD1(db, 'select * from t')).rejects.toThrow('syntax error');
      expect(all).toHaveBeenCalledTimes(1);
    });

    it('stops after the first attempt for an overload on writes, however the error repeats', async () => {
      const all = jest.fn().mockRejectedValue(new Error('D1_ERROR: D1 DB is overloaded'));
      const prepare = jest.fn().mockReturnValue({ bind: jest.fn().mockReturnValue({ all }) });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      await expect(queryD1(db, 'insert into t (id) values ($1)', ['x'])).rejects.toThrow('overloaded');
      expect(all).toHaveBeenCalledTimes(1);
    });

    it('retries SELECT reads up to MAX_ATTEMPTS on SQLITE_BUSY/overload and succeeds when D1 recovers', async () => {
      const all = jest.fn()
        .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is busy'))
        .mockRejectedValueOnce(new Error('D1_ERROR: D1 DB is overloaded'))
        .mockResolvedValueOnce({ results: [{ id: 7 }] });
      const prepare = jest.fn().mockReturnValue({ bind: jest.fn().mockReturnValue({ all }) });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      const result = await queryD1(db, 'select * from t where id = $1', [7]);
      expect(all).toHaveBeenCalledTimes(3);
      expect(result).toEqual({ rows: [{ id: 7 }] });
    });

    it('deduplicates identical concurrent in-flight SELECT queries against the same D1 binding', async () => {
      let resolveQuery;
      const all = jest.fn().mockImplementation(
        () => new Promise((resolve) => { resolveQuery = resolve; })
      );
      const prepare = jest.fn().mockReturnValue({ bind: jest.fn().mockReturnValue({ all }) });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      const p1 = queryD1(db, 'select * from t where id = $1', [99]);
      const p2 = queryD1(db, 'select * from t where id = $1', [99]);
      await Promise.resolve();
      resolveQuery({ results: [{ id: 99 }] });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(all).toHaveBeenCalledTimes(1);
      expect(r1).toEqual({ rows: [{ id: 99 }] });
      expect(r2).toEqual({ rows: [{ id: 99 }] });
    });

    it('gives up after the configured attempts when a transient error keeps repeating', async () => {
      const failure = new Error('D1 storage temporarily unavailable');
      const all = jest.fn().mockRejectedValue(failure);
      const prepare = jest.fn().mockReturnValue({ all });
      const db = { prepare };

      const { queryD1 } = require('../src/db/d1Bridge');
      await expect(queryD1(db, 'select * from t')).rejects.toBe(failure);
      expect(all).toHaveBeenCalledTimes(3);
      expect(failure.d1Attempts).toBe(3);
    });

    it('reports the 1-based positions of undefined bind values', () => {
      const { findUndefinedParameterIndexes } = require('../src/db/d1Bridge');
      expect(findUndefinedParameterIndexes(['a', undefined, null, 0, undefined])).toEqual([2, 5]);
      expect(findUndefinedParameterIndexes(['a'])).toEqual([]);
      expect(findUndefinedParameterIndexes(undefined)).toEqual([]);
    });

    it('drops system_error_logs queries when D1 is overloaded', async () => {
      const { queryD1, markD1Overloaded, resetD1OverloadState, isD1Overloaded } = require('../src/db/d1Bridge');
      markD1Overloaded();
      expect(isD1Overloaded()).toBe(true);

      const prepareMock = jest.fn();
      const db = { prepare: prepareMock };
      const res = await queryD1(db, 'INSERT INTO system_error_logs (id) VALUES ($1)', ['e1']);
      expect(res).toEqual({ rows: [], rowCount: 0 });
      expect(prepareMock).not.toHaveBeenCalled();

      resetD1OverloadState();
      expect(isD1Overloaded()).toBe(false);
    });

    it('marks D1 overloaded and does not retry when system_error_logs fails with retryable error', async () => {
      const { queryD1, resetD1OverloadState, isD1Overloaded } = require('../src/db/d1Bridge');
      resetD1OverloadState();

      const all = jest.fn().mockRejectedValue(new Error('D1_ERROR: too many resources consumed within a 10 second window'));
      const bind = jest.fn().mockReturnValue({ all });
      const prepare = jest.fn().mockReturnValue({ bind });
      const db = { prepare };

      const res = await queryD1(db, 'INSERT INTO system_error_logs (id) VALUES ($1)', ['e2']);
      expect(res).toEqual({ rows: [], rowCount: 0 });
      expect(all).toHaveBeenCalledTimes(1);
      expect(isD1Overloaded()).toBe(true);
      resetD1OverloadState();
    });
  });

  describe('getD1HttpClient', () => {
    const originalFetch = global.fetch;
    const originalEnv = { ...process.env };

    afterEach(() => {
      global.fetch = originalFetch;
      process.env = { ...originalEnv };
    });

    it('returns null when CLOUDFLARE_ACCOUNT_ID/D1_DATABASE_ID/API_TOKEN are not all set', () => {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      delete process.env.CLOUDFLARE_D1_DATABASE_ID;
      delete process.env.CLOUDFLARE_API_TOKEN;
      const { getD1HttpClient } = require('../src/db/d1Bridge');
      expect(getD1HttpClient()).toBeNull();
    });

    // Real bug, found live: execHttp (the raw REST call) returns a pg-like
    // {rows, rowCount} shape, kept as-is since scripts/test-rfq-sms.js calls
    // it directly and depends on that shape — but queryD1() (used for both
    // the native Workers binding and this HTTP shim) reads the native D1
    // binding's real {results, meta} shape. Without translating between the
    // two inside prepare().bind().all(), every `{d1:true}` query run through
    // this client silently returned zero rows with no error, since
    // `result.results` was always undefined on the {rows, rowCount} shape.
    it('queryD1 against the HTTP client shim returns real rows, not an empty array', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              success: true,
              result: [{
                results: [{ email: 'a@b.com' }],
                success: true,
                meta: { changes: 0, rows_read: 4, rows_written: 0, duration: 2 },
              }],
            })
          ),
      });

      const { getD1HttpClient, queryD1 } = require('../src/db/d1Bridge');
      const client = getD1HttpClient();
      const result = await queryD1(client, 'select email from "user" where a = $1', ['x']);

      expect(result).toEqual({
        rows: [{ email: 'a@b.com' }],
        rowCount: 0,
        meta: { rowsRead: 4, rowsWritten: 0, durationMs: 2 },
      });
    });

    it('_execHttp (used directly by scripts/test-rfq-sms.js) retains the raw metadata with its rows', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              success: true,
              result: [{ results: [{ id: 'rfq-1' }], success: true, meta: { changes: 0 } }],
            })
          ),
      });

      const { getD1HttpClient } = require('../src/db/d1Bridge');
      const client = getD1HttpClient();
      const result = await client._execHttp('select id from rfqs where rfq_number = ?', ['RFQ-1']);

      expect(result).toEqual({ rows: [{ id: 'rfq-1' }], rowCount: 0, meta: { changes: 0 } });
    });

    it('handles non-JSON error response from D1 HTTP API', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: () => Promise.resolve('Bad Gateway Error HTML'),
      });

      const { getD1HttpClient } = require('../src/db/d1Bridge');
      const client = getD1HttpClient();
      await expect(client._execHttp('select 1')).rejects.toThrow('D1 HTTP API returned non-JSON (502): Bad Gateway Error HTML');
    });

    it('handles D1 HTTP API error messages from json.errors or raw body', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: () => Promise.resolve(JSON.stringify({ success: false, errors: [{ message: 'Syntax error' }] })),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          text: () => Promise.resolve(JSON.stringify({ success: false })),
        });

      const { getD1HttpClient, resetD1HttpClientCache } = require('../src/db/d1Bridge');
      resetD1HttpClientCache();
      const client = getD1HttpClient();
      await expect(client._execHttp('select bad')).rejects.toThrow('D1 HTTP query failed (400): Syntax error');
      await expect(client._execHttp('select bad2')).rejects.toThrow('D1 HTTP query failed (403):');
    });

    it('supports prepare().all() without bind and batchHttp on the HTTP client', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              success: true,
              result: [{ results: [{ ok: 1 }], meta: { changes: 1 } }],
            })
          ),
      });

      const { getD1HttpClient, resetD1HttpClientCache } = require('../src/db/d1Bridge');
      resetD1HttpClientCache();
      const client = getD1HttpClient();
      const direct = await client.prepare('select 1').all();
      expect(direct).toEqual({ results: [{ ok: 1 }], success: true, meta: { changes: 1 } });

      const batchRes = await client.batch([client.prepare('update t set a = 1')]);
      expect(batchRes).toHaveLength(1);
      expect(batchRes[0]).toEqual({ rows: [{ ok: 1 }], rowCount: 1, meta: { changes: 1 } });
    });

    it('handles batchHttp empty array, non-JSON, and API errors', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      const { getD1HttpClient, resetD1HttpClientCache } = require('../src/db/d1Bridge');
      resetD1HttpClientCache();
      const client = getD1HttpClient();

      expect(await client._batchHttp([])).toEqual([]);
      expect(await client._batchHttp(null)).toEqual([]);

      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: () => Promise.resolve('Error HTML Body'),
      });
      await expect(client._batchHttp([{ sql: 'select 1', params: [] }]))
        .rejects.toThrow('D1 HTTP API returned non-JSON (500): Error HTML Body');

      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: false, errors: [{ message: 'Batch syntax error' }] })),
      });
      await expect(client._batchHttp([{ sql: 'bad sql', params: [] }]))
        .rejects.toThrow('D1 HTTP batch failed (200): Batch syntax error');

      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve(JSON.stringify({ success: false })),
      });
      await expect(client._batchHttp([{ sql: 'bad sql', params: [] }]))
        .rejects.toThrow('D1 HTTP batch failed (400)');

      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({
          success: true,
          result: { rows: [{ ok: 2 }], rowCount: 1, meta: { changes: 1 } },
        })),
      });
      const singleRes = await client._batchHttp([{ sql: 'select 2', params: [] }]);
      expect(singleRes).toEqual([{ rows: [{ ok: 2 }], rowCount: 1, meta: { changes: 1 } }]);
    });
  });

  describe('batchD1', () => {
    it('rejects statements exceeding Cloudflare D1 100 bound-parameter limit', async () => {
      const { batchD1, queryD1, D1_MAX_BOUND_PARAMS } = require('../src/db/d1Bridge');
      const placeholders = Array.from({ length: D1_MAX_BOUND_PARAMS + 1 }, () => '$1').join(', ');
      const db = {
        prepare: jest.fn(() => ({ bind: jest.fn(), all: jest.fn() })),
        batch: jest.fn(),
      };
      await expect(batchD1(db, [{ text: `SELECT ${placeholders}`, params: ['x'] }]))
        .rejects.toMatchObject({ code: 'D1_BOUND_PARAMS_LIMIT_EXCEEDED' });
      await expect(queryD1(db, `SELECT ${placeholders}`, ['x']))
        .rejects.toMatchObject({ code: 'D1_BOUND_PARAMS_LIMIT_EXCEEDED' });
      expect(db.batch).not.toHaveBeenCalled();
    });

    it('executes statements as a batch against workers binding and maps results', async () => {
      const batchMock = jest.fn().mockResolvedValue([
        { results: [{ id: 1 }], meta: { changes: 1 } },
        { results: [], meta: { changes: 0 } },
      ]);
      const bindMock = jest.fn().mockReturnValue({});
      const prepareMock = jest.fn().mockImplementation((sql) => ({
        bind: bindMock,
      }));
      const db = { prepare: prepareMock, batch: batchMock };

      const { batchD1 } = require('../src/db/d1Bridge');
      const results = await batchD1(db, [
        { text: 'insert into t (id) values ($1)', params: [1] },
        { text: 'delete from t where id = $1', params: [2] },
      ]);

      expect(batchMock).toHaveBeenCalled();
      expect(results).toEqual([
        { rows: [{ id: 1 }], rowCount: 1 },
        { rows: [], rowCount: 0 },
      ]);
    });

    it('binds reordered and repeated placeholders in SQL occurrence order', async () => {
      const bind = jest.fn().mockReturnValue({});
      const prepare = jest.fn().mockReturnValue({ bind });
      const db = {
        prepare,
        batch: jest.fn().mockResolvedValue([
          { results: [], meta: { changes: 1 } },
        ]),
      };

      const { batchD1 } = require('../src/db/d1Bridge');
      await batchD1(db, [{
        text: 'UPDATE t SET value = $3 WHERE owner_id = $2 AND EXISTS (SELECT 1 FROM links WHERE id = $1 OR fallback_id = $1)',
        params: ['link-id', 'owner-id', 'plan'],
      }]);

      expect(prepare).toHaveBeenCalledWith(
        'UPDATE t SET value = ? WHERE owner_id = ? AND EXISTS (SELECT 1 FROM links WHERE id = ? OR fallback_id = ?)'
      );
      expect(bind).toHaveBeenCalledWith('plan', 'owner-id', 'link-id', 'link-id');
    });

it('does not retry a batch that hits a D1 overload', async () => {
      const overload = new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window');
      const batchMock = jest.fn().mockRejectedValue(overload);
      const prepareMock = jest.fn().mockReturnValue({});
      const db = { prepare: prepareMock, batch: batchMock };

      const { batchD1 } = require('../src/db/d1Bridge');
      await expect(batchD1(db, [{ text: 'insert into t (id) values (1)' }])).rejects.toBe(overload);
      expect(batchMock).toHaveBeenCalledTimes(1);
      expect(overload.d1Attempts).toBe(1);
    });

    it('retries a transient batch failure that is not an overload and succeeds', async () => {
      const batchMock = jest.fn()
        .mockRejectedValueOnce(new Error('D1 storage temporarily unavailable'))
        .mockResolvedValueOnce([
          { results: [{ id: 1 }], meta: { changes: 1 } },
        ]);
      const prepareMock = jest.fn().mockReturnValue({});
      const db = { prepare: prepareMock, batch: batchMock };

      const { batchD1 } = require('../src/db/d1Bridge');
      const results = await batchD1(db, [{ text: 'insert into t (id) values (1)' }]);
      expect(batchMock).toHaveBeenCalledTimes(2);
      expect(results).toEqual([{ rows: [{ id: 1 }], rowCount: 1 }]);
    });

    it('gives up on a batch after the configured attempts when a transient error repeats', async () => {
      const failure = new Error('D1 storage temporarily unavailable');
      const batchMock = jest.fn().mockRejectedValue(failure);
      const prepareMock = jest.fn().mockReturnValue({});
      const db = { prepare: prepareMock, batch: batchMock };

      const { batchD1 } = require('../src/db/d1Bridge');
      await expect(batchD1(db, [{ text: 'insert into t (id) values (1)' }])).rejects.toBe(failure);
      expect(batchMock).toHaveBeenCalledTimes(3);
      expect(failure.d1Attempts).toBe(3);
    });

    it('handles batch results that already have rows/rowCount (HTTP client)', async () => {
      const batchMock = jest.fn().mockResolvedValue([
        { rows: [{ id: 10 }], rowCount: 1 },
      ]);
      const db = {
        prepare: jest.fn().mockReturnValue({}),
        batch: batchMock,
      };

      const { batchD1 } = require('../src/db/d1Bridge');
      const results = await batchD1(db, [{ text: 'select 1' }]);
      expect(results).toEqual([{ rows: [{ id: 10 }], rowCount: 1 }]);
    });

    it('executes multi-statement batches with the atomic D1 HTTP adapter', async () => {
      const batchMock = jest.fn().mockResolvedValue([
        { rows: [], rowCount: 1, meta: { changes: 1 } },
        { rows: [{ id: 1 }], rowCount: 1, meta: { changes: 1 } },
      ]);
      const bindMock = jest.fn().mockReturnValue({});
      const prepareMock = jest.fn().mockImplementation(() => ({
        bind: bindMock,
      }));
      const db = {
        _isHttpClient: true,
        prepare: prepareMock,
        batch: batchMock,
      };
      const { batchD1 } = require('../src/db/d1Bridge');

      const results = await batchD1(db, [
        { text: 'delete from t where id = $1', params: [1] },
        { text: 'insert into t (id) values ($1)', params: [1] },
      ]);
      expect(db.prepare).toHaveBeenCalledTimes(2);
      expect(batchMock).toHaveBeenCalledTimes(1);
      expect(results).toEqual([
        { rows: [], rowCount: 1, meta: { changes: 1 } },
        { rows: [{ id: 1 }], rowCount: 1, meta: { changes: 1 } },
      ]);
    });
  });

  describe('edge cases', () => {
    it('returns cached _d1HttpClient on subsequent calls', () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      const { getD1HttpClient, resetD1HttpClientCache } = require('../src/db/d1Bridge');
      resetD1HttpClientCache();
      const client1 = getD1HttpClient();
      const client2 = getD1HttpClient();
      expect(client1).toBe(client2);
    });

    it('handles non-array json.result and empty result in execHttp', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
      process.env.CLOUDFLARE_D1_DATABASE_ID = 'db-1';
      process.env.CLOUDFLARE_API_TOKEN = 'token-1';
      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          text: () => Promise.resolve(JSON.stringify({ success: true, result: { results: [{ x: 1 }], meta: { changes: 1 } } })),
        })
        .mockResolvedValueOnce({
          ok: true,
          text: () => Promise.resolve(JSON.stringify({ success: true, result: null })),
        });

      const { getD1HttpClient, resetD1HttpClientCache } = require('../src/db/d1Bridge');
      resetD1HttpClientCache();
      const client = getD1HttpClient();
      const res1 = await client._execHttp('select 1');
      expect(res1).toEqual({ rows: [{ x: 1 }], rowCount: 1, meta: { changes: 1 } });

      const res2 = await client._execHttp('select 2');
      expect(res2).toEqual({ rows: [], rowCount: undefined });
    });

    it('handles batch results with missing results/meta', async () => {
      const batchMock = jest.fn().mockResolvedValue([{}]);
      const db = { prepare: jest.fn().mockReturnValue({}), batch: batchMock };
      const { batchD1 } = require('../src/db/d1Bridge');
      const results = await batchD1(db, [{ text: 'select 1' }]);
      expect(results).toEqual([{ rows: [], rowCount: undefined }]);
    });

    it('adds every batched statement to the active request counters, with the wall time recorded once', async () => {
      const { batchD1 } = require('../src/db/d1Bridge');
      const { createRequestContext, runWithRequestContext, summarizeD1Counters } = require('../src/services/requestContext');
      const db = {
        prepare: jest.fn().mockReturnValue({}),
        batch: jest.fn().mockResolvedValue([
          { results: [], meta: { rows_read: 40, rows_written: 0 } },
          { rows: [], rowCount: 1, meta: { rowsRead: 2, rowsWritten: 1 } },
          { results: [] },
        ]),
      };
      const context = createRequestContext({ requestId: 'req-batch', method: 'GET', path: '/api/bootstrap' });

      await runWithRequestContext(context, () => batchD1(db, [
        { text: 'select 1' },
        { text: 'update t set x = 1' },
        { text: 'select 2' },
      ]));

      const counters = summarizeD1Counters(context);
      expect(counters).toMatchObject({ d1Queries: 3, d1Errors: 0, d1RowsRead: 42, d1RowsWritten: 1 });
      expect(Number.isFinite(counters.d1DurationMs)).toBe(true);
    });

    it('records a failed batch once, flagging a D1 overload', async () => {
      const { batchD1 } = require('../src/db/d1Bridge');
      const { createRequestContext, runWithRequestContext, summarizeD1Counters } = require('../src/services/requestContext');
      const overload = new Error('D1 DB is overloaded. Too many resources consumed within a 10 second window');
      const db = { prepare: jest.fn().mockReturnValue({}), batch: jest.fn().mockRejectedValue(overload) };
      const context = createRequestContext({ requestId: 'req-batch-fail', method: 'GET', path: '/api/bootstrap' });

      await expect(runWithRequestContext(context, () => batchD1(db, [{ text: 'select 1' }]))).rejects.toBe(overload);

      expect(summarizeD1Counters(context)).toMatchObject({ d1Queries: 1, d1Errors: 1, d1OverloadErrors: 1 });
    });

    it('expandD1Params handles default params and non-array params', () => {
      const { expandD1Params } = require('../src/db/d1Bridge');
      expect(expandD1Params('select 1')).toEqual([]);
      expect(expandD1Params('select 1', null)).toEqual([]);
    });

    it('catches and returns null when globalThis access throws', () => {
      const { getD1Binding, getWaitUntil } = require('../src/db/d1Bridge');
      const origEnv = Object.getOwnPropertyDescriptor(globalThis, '__CF_ENV__');
      Object.defineProperty(globalThis, '__CF_ENV__', {
        get() { throw new Error('Simulated access error'); },
        configurable: true,
      });
      expect(getD1Binding()).toBeNull();
      if (origEnv) {
        Object.defineProperty(globalThis, '__CF_ENV__', origEnv);
      } else {
        delete globalThis.__CF_ENV__;
      }

      const origWait = Object.getOwnPropertyDescriptor(globalThis, '__CF_WAIT_UNTIL__');
      Object.defineProperty(globalThis, '__CF_WAIT_UNTIL__', {
        get() { throw new Error('Simulated access error'); },
        configurable: true,
      });
      expect(getWaitUntil()).toBeNull();
      if (origWait) {
        Object.defineProperty(globalThis, '__CF_WAIT_UNTIL__', origWait);
      } else {
        delete globalThis.__CF_WAIT_UNTIL__;
      }
    });
  });
});
