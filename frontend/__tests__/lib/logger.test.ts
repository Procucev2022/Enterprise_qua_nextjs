import { authClient } from '@/lib/authClient';
import { logger, ClientLogger, nextLogEntryId } from '@/lib/logger';

describe('Frontend Client Logger Unit Tests', () => {
  beforeEach(() => {
    logger.clearLogs();
    jest.clearAllMocks();
  });

  test('logs INFO, WARN, ERROR, DEBUG, AUDIT entries with formatted metadata and default parameters', () => {
    // Default log call
    const defaultLog = logger.log('INFO', 'Simple log');
    expect(defaultLog.level).toBe('INFO');
    expect(defaultLog.category).toBe('UI_ACTION');
    expect(defaultLog.userEmail).toBeUndefined();
    expect(defaultLog.metadata).toEqual({});

    const infoLog = logger.info('User opened modal', { modalId: 'rfq-preview', userEmail: 'custom@buyer.com' }, 'UI_MODAL');
    expect(infoLog.level).toBe('INFO');
    expect(infoLog.message).toBe('User opened modal');
    expect(infoLog.category).toBe('UI_MODAL');
    expect(infoLog.userEmail).toBe('custom@buyer.com');
    expect(infoLog.metadata).toEqual({ modalId: 'rfq-preview' });
    expect(infoLog.timestamp).toBeDefined();

    const warnLog = logger.warn('Subscription free trial limit reached', { remainingFreeRFQs: 0 });
    expect(warnLog.level).toBe('WARN');

    const err = new Error('Fetch failed');
    const errLog = logger.error('Failed to dispatch RFQ emails', { error: err });
    expect(errLog.level).toBe('ERROR');
    expect(errLog.stackTrace).toBeDefined();

    const debugLog = logger.debug('Rendering line items table');
    expect(debugLog.level).toBe('DEBUG');

    const auditLog = logger.audit('Signed PO Order #PO-909', 'buyer@tatasteel.com', { poAmount: 45000 });
    expect(auditLog.level).toBe('AUDIT');
    expect(auditLog.userEmail).toBe('buyer@tatasteel.com');

    const auditDefault = logger.audit('Default audit action', 'admin@procucev.com');
    expect(auditDefault.level).toBe('AUDIT');
  });

  test('getLogs filters buffer by level, category, search query', () => {
    logger.info('Buyer updated delivery date', { date: '2026-10-01' }, 'BUYER_ACTION');
    logger.warn('Unsaved changes in form', {}, 'FORM_VALIDATION');
    logger.error('API 500 internal server error', {}, 'NETWORK');

    // Filter by level
    const errorsOnly = logger.getLogs({ level: 'ERROR' });
    expect(errorsOnly.length).toBe(1);
    expect(errorsOnly[0].level).toBe('ERROR');

    // Filter by category
    const formLogs = logger.getLogs({ category: 'FORM' });
    expect(formLogs.length).toBe(1);

    // Filter by search query
    const searchResults = logger.getLogs({ search: 'delivery date' });
    expect(searchResults.length).toBe(1);

    // Search query matching metadata
    const searchMeta = logger.getLogs({ search: '2026-10-01' });
    expect(searchMeta.length).toBe(1);

    // No filter returns all
    expect(logger.getLogs().length).toBe(3);
  });

  test('respects max buffer size and clears buffer with clearLogs', () => {
    const customLogger = new ClientLogger(5);
    for (let i = 0; i < 10; i++) {
      customLogger.info(`Message ${i}`);
    }
    expect(customLogger.getLogs().length).toBe(5);

    customLogger.clearLogs();
    expect(customLogger.getLogs().length).toBe(0);
  });

  test('records rejected remote sync attempts without recursively sending them', async () => {
    const originalFetch = global.fetch;
    const mockFetch = jest.fn().mockImplementation(() => Promise.reject(new Error('Network offline')));
    global.fetch = mockFetch as any;

    const originalEnv = process.env.NODE_ENV;
    (process.env as any).NODE_ENV = 'development';

    const testLogger = new ClientLogger(50);
    testLogger.info('Remote dispatch test', { key: 'value' });
    testLogger.warn('Warning test');
    testLogger.error('Error test', { error: new Error('Client exception') });

    // Headers are matched loosely: a signed-in session also attaches an
    // Authorization header, and asserting the exact object made this test fail for
    // a reason unrelated to logging.
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/logs',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      })
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    const syncFailures = testLogger.getLogs({ category: 'LOG_SYNC' });
    expect(syncFailures).toHaveLength(1);
    expect(syncFailures[0].level).toBe('ERROR');
    expect(syncFailures[0].metadata).toMatchObject({ errorName: 'Error' });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    const remoteErrorPayload = JSON.parse(mockFetch.mock.calls[2][1].body as string);
    expect(remoteErrorPayload.stackTrace).toContain('Error: Client exception');
    expect(remoteErrorPayload.metadata.errorName).toBe('Error');

    (process.env as any).NODE_ENV = originalEnv;
    global.fetch = originalFetch;
  });

  test('records non-success HTTP responses and normalizes unknown thrown values', async () => {
    const originalFetch = global.fetch;
    const mockFetch = jest.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockRejectedValueOnce('network-down');
    global.fetch = mockFetch as any;

    const testLogger = new ClientLogger(10);
    testLogger.info('HTTP failure');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(testLogger.getLogs({ category: 'LOG_SYNC' })[0].metadata).toEqual({ status: 503 });

    // A separate logger keeps its own throttle window and records unexpected
    // non-Error rejection values without copying the raw value into logs.
    const secondLogger = new ClientLogger(10);
    secondLogger.info('Unknown transport failure');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secondLogger.getLogs({ category: 'LOG_SYNC' })[0].metadata).toEqual({ errorName: 'UnknownError' });

    global.fetch = originalFetch;
  });

  test('handles remote sync disabled', () => {
    const testLogger = new ClientLogger(50);
    testLogger.isRemoteSyncEnabled = false;
    const entry = testLogger.info('Sync disabled log');
    expect(entry.message).toBe('Sync disabled log');
  });

  describe('remote sync details', () => {
    const originalFetch = global.fetch;
    let mockFetch: jest.Mock;

    beforeEach(() => {
      mockFetch = jest.fn().mockResolvedValue({ ok: true });
      global.fetch = mockFetch as unknown as typeof fetch;
    });

    afterEach(() => {
      jest.useRealTimers();
      global.fetch = originalFetch;
    });

    test('uses the anonymous client-error endpoint when no one is signed in', () => {
      const session = authClient.getSessionUser();
      const token = authClient.getToken();
      authClient.setSession(null, null);
      try {
        new ClientLogger(5).error('Signed-out failure');
        expect(mockFetch).toHaveBeenCalledWith(
          '/api/logs/client-error',
          expect.objectContaining({ headers: { 'Content-Type': 'application/json' } })
        );
      } finally {
        authClient.setSession(session, token);
      }
    });

    test('reports how many sync failures it held back during the one-minute throttle', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      mockFetch.mockResolvedValue({ ok: false, status: 500 });
      const testLogger = new ClientLogger(20);

      testLogger.info('First');
      testLogger.info('Second');
      testLogger.info('Third');
      await jest.advanceTimersByTimeAsync(0);
      expect(testLogger.getLogs({ category: 'LOG_SYNC' })).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(60_000);
      testLogger.info('Fourth');
      await jest.advanceTimersByTimeAsync(0);
      const failures = testLogger.getLogs({ category: 'LOG_SYNC' });
      expect(failures).toHaveLength(2);
      expect(failures[0].metadata).toEqual({ status: 500, suppressedRemoteSyncFailures: 2 });
    });

    test('keeps the buffer within its limit when it records a sync failure', async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 502 });
      const tinyLogger = new ClientLogger(1);
      tinyLogger.info('Only entry');
      await new Promise((resolve) => setTimeout(resolve, 0));
      const entries = tinyLogger.getLogs();
      expect(entries).toHaveLength(1);
      expect(entries[0].category).toBe('LOG_SYNC');
    });
  });

  describe('entries kept in the browser', () => {
    const originalFetch = global.fetch;
    let mockFetch: jest.Mock;

    beforeEach(() => {
      mockFetch = jest.fn().mockResolvedValue({ ok: true });
      global.fetch = mockFetch as unknown as typeof fetch;
    });

    afterEach(() => {
      jest.useRealTimers();
      global.fetch = originalFetch;
    });

    test('a localOnly entry is buffered but never sent to the backend', () => {
      const testLogger = new ClientLogger(10);
      const entry = testLogger.log('WARN', 'Kept in the browser', { key: 'value' }, 'LOCAL_TEST', { localOnly: true });
      expect(entry).toMatchObject({ level: 'WARN', category: 'LOCAL_TEST', metadata: { key: 'value' } });
      expect(testLogger.getLogs({ category: 'LOCAL_TEST' })).toHaveLength(1);
      expect(mockFetch).not.toHaveBeenCalled();

      testLogger.info('Sent as usual');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    test('pauseRemoteSync keeps entries local until the pause ends, and a shorter pause does not cut it short', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const testLogger = new ClientLogger(10);

      testLogger.pauseRemoteSync(2000, 'PAUSE_TEST');
      testLogger.pauseRemoteSync(500, 'SHORTER_PAUSE');
      testLogger.error('Failure handled during the pause', { status: 503 });
      jest.advanceTimersByTime(1999);
      testLogger.warn('Still inside the pause');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(testLogger.getLogs()).toHaveLength(2);

      jest.advanceTimersByTime(1);
      testLogger.info('Sent after the pause');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    test('records a remote sync that throws before sending, for Error and non-Error values', () => {
      global.fetch = jest.fn(() => {
        throw new TypeError('fetch is blocked');
      }) as unknown as typeof fetch;
      const errorLogger = new ClientLogger(10);
      errorLogger.info('Synchronous transport failure');
      expect(errorLogger.getLogs({ category: 'LOG_SYNC' })[0].metadata).toEqual({ errorName: 'TypeError' });

      global.fetch = jest.fn(() => {
        throw 'blocked';
      }) as unknown as typeof fetch;
      const valueLogger = new ClientLogger(10);
      valueLogger.info('Synchronous non-Error failure');
      expect(valueLogger.getLogs({ category: 'LOG_SYNC' })[0].metadata).toEqual({ errorName: 'UnknownError' });
    });

    test('the console says why an entry was not sent', () => {
      const env = process.env as Record<string, string | undefined>;
      const originalNodeEnv = env.NODE_ENV;
      env.NODE_ENV = 'development';
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        const testLogger = new ClientLogger(10);
        testLogger.log('WARN', 'Local entry', {}, 'LOCAL_TEST', { localOnly: true });
        expect(String(warnSpy.mock.calls[0][0])).toContain('[not sent to backend: LOCAL_TEST]');

        testLogger.info('Sent entry');
        expect(String(logSpy.mock.calls[0][0])).not.toContain('not sent to backend');
      } finally {
        env.NODE_ENV = originalNodeEnv;
        warnSpy.mockRestore();
        logSpy.mockRestore();
      }
    });
  });

  describe('nextLogEntryId', () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

    afterEach(() => {
      if (originalCrypto) {
        Object.defineProperty(globalThis, 'crypto', originalCrypto);
      } else {
        Reflect.deleteProperty(globalThis, 'crypto');
      }
    });

    test('uses the platform UUID when crypto.randomUUID is available', () => {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: { randomUUID: () => '3f2b8c1e-6a4d-4b7e-9c2a-1d2e3f4a5b6c' },
      });
      expect(nextLogEntryId(1700000000000)).toBe('flog-3f2b8c1e-6a4d-4b7e-9c2a-1d2e3f4a5b6c');
    });

    test('falls back to a unique per-session sequence when randomUUID is unavailable', () => {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
      const first = nextLogEntryId(1700000000000);
      const second = nextLogEntryId(1700000000000);
      expect(first.startsWith('flog-1700000000000-')).toBe(true);
      expect(second.startsWith('flog-1700000000000-')).toBe(true);
      expect(first).not.toBe(second);
    });

    test('falls back when no crypto object exists at all', () => {
      Reflect.deleteProperty(globalThis, 'crypto');
      expect(nextLogEntryId(42)).toMatch(/^flog-42-\d+$/);
    });
  });
});
