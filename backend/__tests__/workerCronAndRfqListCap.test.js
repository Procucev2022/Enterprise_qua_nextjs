'use strict';

const fs = require('fs');
const path = require('path');

describe('Worker 1-minute cron & RFQ list endpoint caps', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('worker.mjs * * * * * cron invokes pollBothInboxesOnce without passing ensureHydrated / hydrateFromDB', () => {
    const workerSrc = fs.readFileSync(path.resolve(__dirname, '../src/worker.mjs'), 'utf8');
    expect(workerSrc).toContain('emailGatewayService.pollBothInboxesOnce()');
    expect(workerSrc).not.toContain('pollBothInboxesOnce(undefined, undefined, { ensureHydrated');
  });

  test('getRFQs enforces default limit=50, max limit=100, and strips heavy raw/attachment content fields', async () => {
    const rfqController = require('../src/controllers/rfqController');
    const storeService = require('../src/services/storeService');

    const syncSpy = jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue([]);
    jest.spyOn(storeService, 'getRFQs').mockReturnValue([
      {
        id: 'rfq-cap-1',
        rfqNumber: 'RFQ261012000001',
        title: 'Cap Test',
        status: 'Quotes Pending',
        buyerAccountId: 'buyer-1',
        createdAt: '2026-12-10T05:00:00Z',
        raw: '{"huge":"blob"}',
        extractedText: 'very large extracted text',
        documentText: 'very large document text',
        rawBodyText: 'raw body',
        bodyHtml: '<p>html</p>',
        attachments: [{ fileName: 'spec.pdf', content: 'base64-huge', dataUrl: 'data:...' }],
        quotes: [
          {
            id: 'q-1',
            unitPrice: 100,
            raw: '{"quote":"blob"}',
            extractedText: 'quote ext',
            attachments: [{ fileName: 'q.pdf', base64: 'base64-huge' }],
          },
        ],
      },
    ]);

    const res = {
      setHeader: jest.fn(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await rfqController.getRFQs(
      { query: { limit: '500' }, user: { id: 'u-1', role: 'admin' } },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(syncSpy).toHaveBeenCalledWith(true, null, 100);
    const payload = res.json.mock.calls[0][0];
    expect(payload.success).toBe(true);
    const item = payload.data[0];
    expect(item.raw).toBeUndefined();
    expect(item.extractedText).toBeUndefined();
    expect(item.documentText).toBeUndefined();
    expect(item.rawBodyText).toBeUndefined();
    expect(item.bodyHtml).toBeUndefined();
    expect(item.attachments[0]).toEqual({ fileName: 'spec.pdf' });
    expect(item.quotes[0].raw).toBeUndefined();
    expect(item.quotes[0].attachments[0]).toEqual({ fileName: 'q.pdf' });

    syncSpy.mockClear();
    await rfqController.getRFQs(
      { query: {}, user: { id: 'u-1', role: 'admin' } },
      res,
      next
    );
    expect(syncSpy).toHaveBeenCalledWith(true, null, 50);
  });

  test('getAllRFQs enforces default limit=50, max limit=100, and strips heavy fields', async () => {
    const rfqController = require('../src/controllers/rfqController');
    const storeService = require('../src/services/storeService');

    const pageSpy = jest.spyOn(storeService, 'getRFQsPage').mockResolvedValue({
      rows: [
        {
          id: 'rfq-all-1',
          rfqNumber: 'RFQ261012000002',
          title: 'CM List Test',
          status: 'Quotes Pending',
          raw: '{"huge":"blob"}',
          extractedText: 'huge text',
          attachments: [{ fileName: 'boq.xlsx', content: 'huge-binary' }],
        },
      ],
      total: 1,
      page: 1,
      limit: 100,
      totalPages: 1,
    });

    const res = { json: jest.fn() };
    const next = jest.fn();

    await rfqController.getAllRFQs(
      { query: { limit: '500', page: '1' }, user: { id: 'cm-1', role: 'category_manager' } },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 100, page: 1 }));
    const payload = res.json.mock.calls[0][0];
    expect(payload.data[0].raw).toBeUndefined();
    expect(payload.data[0].extractedText).toBeUndefined();
    expect(payload.data[0].attachments[0]).toEqual({ fileName: 'boq.xlsx' });

    pageSpy.mockClear();
    await rfqController.getAllRFQs(
      { query: {}, user: { id: 'cm-1', role: 'category_manager' } },
      res,
      next
    );
    expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, page: 1 }));
  });

  test('worker.mjs invokes userSearchTextQueries.backfillUserSearchText and covers all backfill & readiness branches', async () => {
    const workerSrc = fs.readFileSync(path.resolve(__dirname, '../src/worker.mjs'), 'utf8');
    expect(workerSrc).toContain('userSearchText.backfillUserSearchText()');

    const pool = require('../src/db/pool');
    const d1Bridge = require('../src/db/d1Bridge');
    const userSearchTextQueries = require('../src/db/userSearchTextQueries');
    userSearchTextQueries.__resetForTests();

    expect(userSearchTextQueries.deriveUserPhoneColumns('+91 98084-94950')).toEqual({
      phone: '+919808494950',
      phoneDigits: '919808494950',
      phoneLast10: '9808494950',
    });

    // When D1 binding is absent, readiness is false and backfill returns no-d1
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    await expect(userSearchTextQueries.isUserSearchTextReady()).resolves.toBe(false);
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toEqual({
      completed: false,
      batches: 0,
      stoppedBy: 'no-d1',
    });

    // Simulate D1 runtime present + overloaded pre-check + no-storage
    const fakeD1 = { prepare: jest.fn(), batch: jest.fn() };
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(fakeD1);
    jest.spyOn(d1Bridge, 'isD1Overloaded').mockReturnValueOnce(true);
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toEqual({
      completed: false,
      batches: 0,
      stoppedBy: 'd1-overloaded',
    });

    // Pool missing storage during readiness check
    userSearchTextQueries.__resetForTests();
    jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
    await expect(userSearchTextQueries.isUserSearchTextReady()).resolves.toBe(false);

    // Readiness check: missing table, generic error, and valid cached readiness
    userSearchTextQueries.__resetForTests();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('no such table: user_search_text'));
    await expect(userSearchTextQueries.isUserSearchTextReady()).resolves.toBe(false);

    userSearchTextQueries.__resetForTests();
    jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('transient read error'));
    await expect(userSearchTextQueries.isUserSearchTextReady()).resolves.toBe(false);

    // Concurrent in-flight readiness dedup + cached ready hit
    userSearchTextQueries.__resetForTests();
    jest.spyOn(pool, 'query').mockResolvedValueOnce({ rows: [{ last_user_rowid: 5, completed_at: '2026-12-17T00:00:00Z' }] });
    const [r1, r2] = await Promise.all([
      userSearchTextQueries.isUserSearchTextReady(),
      userSearchTextQueries.isUserSearchTextReady(),
    ]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    await expect(userSearchTextQueries.isUserSearchTextReady()).resolves.toBe(true);

    // Backfill when table is not migrated yet (null state)
    userSearchTextQueries.__resetForTests();
    jest.spyOn(d1Bridge, 'isD1Overloaded').mockReturnValue(false);
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toEqual({
      completed: false,
      batches: 0,
      stoppedBy: 'not-migrated',
    });
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toEqual({
      completed: false,
      batches: 0,
      stoppedBy: 'not-migrated',
    });

    // readBackfillState retryable vs fatal error
    jest.spyOn(d1Bridge, 'isRetryableD1Error').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toEqual({
      completed: false,
      batches: 0,
      stoppedBy: 'd1-overloaded',
    });
    jest.spyOn(d1Bridge, 'isRetryableD1Error').mockReturnValue(false);
    jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('fatal read state err'));
    await expect(userSearchTextQueries.backfillUserSearchText()).rejects.toThrow('fatal read state err');

    // MAX_USER_ROWID_SQL retryable error
    jest.spyOn(d1Bridge, 'isRetryableD1Error').mockReturnValue(true);
    jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toEqual({
      completed: false,
      batches: 0,
      cursor: 0,
      stoppedBy: 'd1-overloaded',
    });

    // Time-budget and multi-batch progress + pause between batches
    jest.spyOn(d1Bridge, 'isRetryableD1Error').mockReturnValue(false);
    const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
    jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 25000 }] });
    let tick = 0;
    const budgetStop = await userSearchTextQueries.backfillUserSearchText({
      now: () => {
        tick += 5000;
        return tick;
      },
      sleep: async () => {},
    });
    expect(budgetStop.completed).toBe(false);
    expect(budgetStop.stoppedBy).toBe('time-budget');

    // Batch-limit + overloaded mid-loop + defaultSleep branches
    userSearchTextQueries.__resetForTests();
    jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 500000 }] });
    const batchStop = await userSearchTextQueries.backfillUserSearchText({ sleep: async () => {} });
    expect(batchStop.completed).toBe(false);
    expect(batchStop.stoppedBy).toBe('batch-limit');

    // defaultSleep invoked cleanly across 2 short batches
    userSearchTextQueries.__resetForTests();
    const timerSpy = jest.spyOn(global, 'setTimeout').mockImplementation((fn) => {
      if (typeof fn === 'function') fn();
      return 0;
    });
    jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 1500 }] })
      .mockResolvedValueOnce({ rows: [] });
    await userSearchTextQueries.backfillUserSearchText();
    timerSpy.mockRestore();

    userSearchTextQueries.__resetForTests();
    jest.spyOn(d1Bridge, 'isD1Overloaded')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 2 }] });
    const midOverload = await userSearchTextQueries.backfillUserSearchText({ sleep: async () => {} });
    expect(midOverload.stoppedBy).toBe('d1-overloaded');

    // Full completion across 1 batch and cached re-run
    userSearchTextQueries.__resetForTests();
    jest.spyOn(d1Bridge, 'isD1Overloaded').mockReturnValue(false);
    const querySpy = jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 2 }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await userSearchTextQueries.backfillUserSearchText({ sleep: async () => {} });
    expect(res.completed).toBe(true);
    expect(res.batches).toBe(1);
    expect(batchSpy).toHaveBeenCalled();
    await expect(userSearchTextQueries.isUserSearchTextReady()).resolves.toBe(true);

    querySpy.mockResolvedValueOnce({ rows: [{ last_user_rowid: 2, completed_at: '2026-12-17T00:00:00Z' }] });
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toEqual({
      completed: true,
      batches: 0,
      cursor: 2,
    });

    // Pausable CPU limit error during batchD1 & COMPLETE_SQL error
    userSearchTextQueries.__resetForTests();
    querySpy
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 10 }] });
    batchSpy.mockRejectedValueOnce(new Error('Worker exceeded its CPU time limit'));
    const paused = await userSearchTextQueries.backfillUserSearchText({ sleep: async () => {} });
    expect(paused.completed).toBe(false);
    expect(paused.stoppedBy).toBe('d1-cpu-limit');

    userSearchTextQueries.__resetForTests();
    batchSpy.mockResolvedValue([]);
    querySpy
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 2 }] })
      .mockRejectedValueOnce(new Error('isolate was reset'));
    const completePaused = await userSearchTextQueries.backfillUserSearchText({ sleep: async () => {} });
    expect(completePaused.completed).toBe(false);
    expect(completePaused.stoppedBy).toBe('d1-cpu-limit');

    // Non-pausable error branches + getD1HttpClient fallback
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue({ query: jest.fn() });
    userSearchTextQueries.__resetForTests();
    querySpy
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockRejectedValueOnce(new Error('fatal max rowid err'));
    await expect(userSearchTextQueries.backfillUserSearchText()).rejects.toThrow('fatal max rowid err');

    userSearchTextQueries.__resetForTests();
    querySpy
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(userSearchTextQueries.backfillUserSearchText()).resolves.toMatchObject({ completed: true, cursor: 0 });

    userSearchTextQueries.__resetForTests();
    querySpy
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 5 }] });
    batchSpy.mockRejectedValueOnce(new Error('fatal batch error'));
    await expect(userSearchTextQueries.backfillUserSearchText({ sleep: async () => {} })).rejects.toThrow('fatal batch error');

    userSearchTextQueries.__resetForTests();
    batchSpy.mockResolvedValue([]);
    querySpy
      .mockResolvedValueOnce({ rows: [{ last_user_rowid: 0, completed_at: null }] })
      .mockResolvedValueOnce({ rows: [{ max_rowid: 2 }] })
      .mockRejectedValueOnce(new Error('fatal complete error'));
    await expect(userSearchTextQueries.backfillUserSearchText({ sleep: async () => {} })).rejects.toThrow('fatal complete error');
  });
});
