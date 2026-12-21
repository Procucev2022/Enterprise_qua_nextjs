const fs = require('fs');
const path = require('path');
const {
  LoggerService,
  logger,
  LOG_LEVELS,
  FRONTEND_LOG_ENTRY_ID_PREFIX,
  isFrontendLogEntry,
} = require('../src/services/loggerService');

describe('Backend LoggerService Unit Tests', () => {
  const testLogsDir = path.resolve(__dirname, '../logs_test');
  let testLogger;

  /**
   * Remove the scratch log directory, retrying briefly on ENOTEMPTY/EBUSY.
   *
   * The logger writes synchronously, but Windows (and OneDrive-synced paths in
   * particular) can still hold a handle for a moment after the write returns, so
   * a bare rmSync intermittently fails once suites run in parallel.
   */
  const removeTestLogsDir = () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (!fs.existsSync(testLogsDir)) return;
      try {
        fs.rmSync(testLogsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        return;
      } catch (err) {
        if (attempt === 7) {
          try {
            const files = fs.readdirSync(testLogsDir);
            for (const file of files) {
              try { fs.unlinkSync(path.join(testLogsDir, file)); } catch (_) {}
            }
          } catch (_) {}
          return;
        }
        const start = Date.now();
        while (Date.now() - start < 100) {}
      }
    }
  };

  beforeEach(() => {
    removeTestLogsDir();
    testLogger = new LoggerService({
      logsDir: testLogsDir,
      maxBufferSize: 10,
      retentionDays: 1,
      maxFileSizeBytes: 1024,
      isLocalLoggingEnabled: true,
    });
  });

  afterEach(() => {
    removeTestLogsDir();
    logger.clear();
  });

  test('LOG_LEVELS constant maps correctly', () => {
    expect(LOG_LEVELS.DEBUG).toBe(0);
    expect(LOG_LEVELS.INFO).toBe(1);
    expect(LOG_LEVELS.WARN).toBe(2);
    expect(LOG_LEVELS.ERROR).toBe(3);
    expect(LOG_LEVELS.AUDIT).toBe(4);
  });

  test('logs INFO, WARN, ERROR, DEBUG, AUDIT entries with structured metadata and stack traces', () => {
    const infoEntry = testLogger.info('Server started', { port: 5000 }, 'SYSTEM_BOOT');
    expect(infoEntry.level).toBe('INFO');
    expect(infoEntry.message).toBe('Server started');
    expect(infoEntry.metadata.port).toBe(5000);
    expect(infoEntry.category).toBe('SYSTEM_BOOT');
    expect(infoEntry.timestamp).toBeDefined();
    expect(infoEntry.id).toBeDefined();

    const warnEntry = testLogger.warn('High memory usage', { memMB: 512 });
    expect(warnEntry.level).toBe('WARN');

    // Direct Error instance
    const err = new Error('Database timeout');
    const errEntry1 = testLogger.error('DB query failed', err, 'DATABASE');
    expect(errEntry1.level).toBe('ERROR');
    expect(errEntry1.stackTrace).toBeDefined();
    expect(errEntry1.metadata.errorMessage).toBe('Database timeout');

    // Error in metadata object
    const errEntry2 = testLogger.error('API failed', { error: new Error('Network failure'), requestId: 'req-123' });
    expect(errEntry2.level).toBe('ERROR');
    expect(errEntry2.correlationId).toBe('req-123');
    expect(errEntry2.stackTrace).toBeDefined();

    const debugEntry = testLogger.debug('Evaluating RFQ quotes', { quotesCount: 4 });
    expect(debugEntry.level).toBe('DEBUG');

    const auditEntry = testLogger.audit('Created RFQ-2026-00450', 'cpo@enterprise.com', { budget: 150000 }, 'RFQ-2026-00450');
    expect(auditEntry.level).toBe('AUDIT');
    expect(auditEntry.userEmail).toBe('cpo@enterprise.com');
    expect(auditEntry.metadata.rfqNumber).toBe('RFQ-2026-00450');

    // Verify files created on disk
    expect(fs.existsSync(path.join(testLogsDir, 'app.log'))).toBe(true);
    expect(fs.existsSync(path.join(testLogsDir, 'error.log'))).toBe(true);
    expect(fs.existsSync(path.join(testLogsDir, 'audit.log'))).toBe(true);
  });

  test('keeps the audit actor in the audit file while masking it from stdout', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    try {
      process.env.NODE_ENV = 'production';
      const auditEntry = testLogger.audit('Updated vendor profile', 'admin@enterprise.example', {
        vendorId: 'vendor-audit-1',
      });
      const auditFileEntry = JSON.parse(
        fs.readFileSync(path.join(testLogsDir, 'audit.log'), 'utf8').trim()
      );

      expect(auditEntry.userEmail).toBe('admin@enterprise.example');
      expect(auditFileEntry.userEmail).toBe('admin@enterprise.example');
      expect(consoleSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(consoleSpy.mock.calls)).toContain('a***@enterprise.example');
      expect(JSON.stringify(consoleSpy.mock.calls)).not.toContain('admin@enterprise.example');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      consoleSpy.mockRestore();
    }
  });

  test('redacts contact details and credentials while preserving safe identifiers', () => {
    const entry = testLogger.warn(
      'SMS to +91 98765 43210 failed for buyer@example.com',
      {
        recipientEmail: 'buyer@example.com',
        formattedNumber: '919876543210',
        authorization: 'Bearer secret-value',
        sessionId: 'session-secret-value',
        privateKey: 'private-key-value',
        inviteUrl: 'https://example.test/invite?email=buyer%40example.com&token=secret-value&rfq=RFQ-100',
        rfqNumber: 'RFQ-100',
        vendorId: 'v-1793740320475-u1ff',
        messageId: '123456789012',
      },
      'DELIVERY'
    );

    const serialized = JSON.stringify(entry);
    expect(entry.message).toContain('b***@example.com');
    expect(entry.message).toContain('***10');
    expect(entry.metadata.recipientEmail).toBe('b***@example.com');
    expect(entry.metadata.formattedNumber).toBe('***10');
    expect(entry.metadata.authorization).toBe('[REDACTED]');
    expect(entry.metadata.sessionId).toBe('[REDACTED]');
    expect(entry.metadata.privateKey).toBe('[REDACTED]');
    expect(entry.metadata.inviteUrl).toContain('email=[REDACTED]');
    expect(entry.metadata.inviteUrl).toContain('token=[REDACTED]');
    expect(entry.metadata.inviteUrl).toContain('rfq=RFQ-100');
    expect(entry.metadata.rfqNumber).toBe('RFQ-100');
    expect(entry.metadata.vendorId).toBe('v-1793740320475-u1ff');
    expect(entry.metadata.messageId).toBe('123456789012');
    expect(serialized).not.toContain('buyer@example.com');
    expect(serialized).not.toContain('919876543210');
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('private-key-value');
  });

  test('keeps query ids and underscore-joined ids intact while still masking phone numbers', () => {
    const entry = testLogger.info(
      'Recorded login log_sess_1796457367325_01502469; call 9876543210 or +919876543210',
      {
        id: 'log_sess_1796457367325_01502469',
        queryId: '120934455768',
        note: 'vendor phone 9876543210',
      },
      'AUTH_LOGIN'
    );

    expect(entry.message).toContain('log_sess_1796457367325_01502469');
    expect(entry.message).not.toContain('9876543210');
    expect(entry.message).toContain('call ***10 or ***10');
    expect(entry.metadata.id).toBe('log_sess_1796457367325_01502469');
    expect(entry.metadata.queryId).toBe('120934455768');
    expect(entry.metadata.note).toBe('vendor phone ***10');
  });

  test('accepts client stack traces and redacts them before persistence', () => {
    const entry = testLogger.error('Browser request failed', {
      stackTrace: 'Error: request failed at buyer@example.com?token=private-token',
      requestId: 'req-client-1',
    }, 'CLIENT_ERROR');

    expect(entry.stackTrace).toContain('b***@example.com');
    expect(entry.stackTrace).toContain('token=[REDACTED]');
    expect(entry.metadata.stackTrace).toBeUndefined();
    expect(entry.metadata.requestId).toBe('req-client-1');
    expect(JSON.stringify(entry)).not.toContain('private-token');
    expect(JSON.stringify(entry)).not.toContain('buyer@example.com');
  });

  test('handles malformed contacts, nested errors, arrays, and cyclic metadata safely', () => {
    const circular = { requestId: 'req-123' };
    circular.parent = circular;
    const entry = testLogger.error('Failed lookup for @example.com', {
      malformedEmail: '@example.com',
      phone: '123',
      values: ['owner@example.com', '919876543210', null],
      errorDetails: new Error('Gateway failed for owner@example.com'),
      circular,
      empty: null,
    });

    expect(entry.message).toContain('@example.com');
    expect(entry.metadata.malformedEmail).toBe('[REDACTED]');
    expect(entry.metadata.phone).toBe('123');
    expect(entry.metadata.values).toEqual(['o***@example.com', '***10', null]);
    expect(entry.metadata.errorDetails.errorMessage).toContain('o***@example.com');
    expect(entry.metadata.circular.parent).toBe('[Circular]');
    expect(entry.metadata.empty).toBeNull();
  });

  test('respects maxBufferSize and evicts oldest items in memory ring buffer', () => {
    for (let i = 0; i < 15; i++) {
      testLogger.info(`Log message ${i}`);
    }
    const stats = testLogger.getLogStats();
    expect(stats.totalLogs).toBe(10);
  });

  test('queryLogs filters by level, category, search query, date ranges, and pagination', () => {
    testLogger.info('User buyer logged in', { userEmail: 'buyer@procucev.com' }, 'AUTH');
    testLogger.warn('Rate limit threshold approaching', { ip: '10.0.0.1' }, 'SECURITY');
    testLogger.error('Failed to connect to Azure service bus', new Error('Timeout'), 'INFRA');
    testLogger.audit('Updated vendor rating', 'admin@procucev.com', { score: 92 });

    // Filter by level
    const errorsOnly = testLogger.queryLogs({ level: 'ERROR' });
    expect(errorsOnly.total).toBe(1);
    expect(errorsOnly.logs[0].level).toBe('ERROR');

    // Filter by category
    const authOnly = testLogger.queryLogs({ category: 'AUTH' });
    expect(authOnly.total).toBe(1);
    expect(authOnly.logs[0].category).toBe('AUTH');

    // Filter by search
    const searchResult = testLogger.queryLogs({ search: 'procucev.com' });
    expect(searchResult.total).toBe(2);

    // Search query matching message text
    const searchMsg = testLogger.queryLogs({ search: 'Rate limit' });
    expect(searchMsg.total).toBe(1);

    // Date range filtering
    const now = new Date();
    const fromPast = new Date(now.getTime() - 60000).toISOString();
    const toFuture = new Date(now.getTime() + 60000).toISOString();
    const dateFiltered = testLogger.queryLogs({ from: fromPast, to: toFuture, limit: 2, offset: 0 });
    expect(dateFiltered.count).toBe(2);
    expect(dateFiltered.total).toBe(4);

    // Out of range date filter
    const pastTo = new Date(now.getTime() - 100000).toISOString();
    const emptyDateResult = testLogger.queryLogs({ to: pastTo });
    expect(emptyDateResult.total).toBe(0);
  });

  test('purgeExpiredLogs clears old entries and truncates large disk files', () => {
    // Write entries
    for (let i = 0; i < 5; i++) {
      testLogger.info(`Log message ${i}`);
    }

    // Set an old timestamp on one log
    testLogger.inMemoryLogs[0].timestamp = '2020-01-01 00:00:00.000 UTC';

    // Simulate oversized file
    const largeContent = 'A'.repeat(2048) + '\n';
    fs.writeFileSync(path.join(testLogsDir, 'app.log'), largeContent, 'utf8');

    const purgeReport = testLogger.purgeExpiredLogs({ maxAgeDays: 30 });
    expect(purgeReport.success).toBe(true);
    expect(purgeReport.purgedMemoryCount).toBe(1);
    expect(purgeReport.diskFilesPurged).toBeGreaterThanOrEqual(1);
  });

  test('isFrontendLogEntry recognises entries the browser logger sent', () => {
    expect(isFrontendLogEntry({ metadata: { id: `${FRONTEND_LOG_ENTRY_ID_PREFIX}3f2b8c1e` } })).toBe(true);
    expect(isFrontendLogEntry({ metadata: { id: 'log-1796873418003-0e4906' } })).toBe(false);
    expect(isFrontendLogEntry({ metadata: { id: 42 } })).toBe(false);
    expect(isFrontendLogEntry({ metadata: {} })).toBe(false);
    expect(isFrontendLogEntry({})).toBe(false);
    expect(isFrontendLogEntry(null)).toBe(false);
  });

  test('logToConsoleOnly writes a frontend entry to the console and stores it nowhere', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.env.NODE_ENV = 'production';
      const entry = testLogger.logToConsoleOnly(
        'ERROR',
        'Admin accounts list request failed',
        { status: 503, id: `${FRONTEND_LOG_ENTRY_ID_PREFIX}3f2b8c1e`, url: '/admin/infra-control' },
        'ADMIN_ACCOUNTS_CLIENT'
      );
      expect(entry).toMatchObject({ level: 'ERROR', category: 'ADMIN_ACCOUNTS_CLIENT', message: 'Admin accounts list request failed' });
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy.mock.calls[0][0]).toContain('[ERROR] [ADMIN_ACCOUNTS_CLIENT] Admin accounts list request failed');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      consoleErrorSpy.mockRestore();
    }

    // Defaults, and no console output inside tests.
    expect(testLogger.logToConsoleOnly('INFO', 'Default category').category).toBe('SYSTEM');
    expect(testLogger.inMemoryLogs).toHaveLength(0);
    expect(testLogger.queryLogs().total).toBe(0);
    expect(fs.existsSync(path.join(testLogsDir, 'app.log'))).toBe(false);
    expect(fs.existsSync(path.join(testLogsDir, 'error.log'))).toBe(false);
  });

  test('purgeExpiredLogs deletes stored frontend entries from memory and the local files, whatever their age', () => {
    const now = testLogger.formatTimestamp();
    const frontendEntry = (message) => JSON.stringify({
      id: 'log-1796873418003-0e4906',
      timestamp: now,
      level: 'ERROR',
      category: 'ADMIN_ACCOUNTS_CLIENT',
      message,
      metadata: { status: 503, url: '/admin/infra-control', id: `${FRONTEND_LOG_ENTRY_ID_PREFIX}${message.length}` },
    });
    const backendEntry = JSON.stringify({ id: 'log-2', timestamp: now, level: 'INFO', category: 'BOOT', message: 'Server started', metadata: {} });
    fs.writeFileSync(
      path.join(testLogsDir, 'app.log'),
      [frontendEntry('Frontend failure one'), backendEntry, 'unstructured line'].join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(path.join(testLogsDir, 'error.log'), `${frontendEntry('Frontend failure two')}\n`, 'utf8');
    testLogger.inMemoryLogs.unshift(
      { ...JSON.parse(frontendEntry('Frontend failure in memory')) },
      { ...JSON.parse(backendEntry) }
    );

    const report = testLogger.purgeExpiredLogs({ maxAgeDays: 30 });

    expect(report.frontendEntriesPurged).toBe(3);
    expect(report.purgedMemoryCount).toBe(1);
    expect(report.diskFilesPurged).toBe(2);
    expect(testLogger.inMemoryLogs.map((entry) => entry.message)).toEqual(['Server started']);
    const appLog = fs.readFileSync(path.join(testLogsDir, 'app.log'), 'utf8');
    expect(appLog).not.toContain(FRONTEND_LOG_ENTRY_ID_PREFIX);
    expect(appLog).toContain('Server started');
    expect(appLog).toContain('unstructured line');
    expect(fs.readFileSync(path.join(testLogsDir, 'error.log'), 'utf8')).toBe('');

    // A second purge has nothing left to delete.
    expect(testLogger.purgeExpiredLogs({ maxAgeDays: 30 }).frontendEntriesPurged).toBe(0);
  });

  test('purges expired disk entries automatically after the configured write threshold', () => {
    const automaticLogger = new LoggerService({
      logsDir: testLogsDir,
      maxFileSizeBytes: 4096,
      purgeAfterWrites: 2,
      purgeCheckIntervalMs: Number.MAX_SAFE_INTEGER,
      isLocalLoggingEnabled: true,
    });
    const oldEntry = {
      timestamp: '2020-01-01 00:00:00.000 UTC',
      level: 'INFO',
      message: 'expired disk entry',
    };
    fs.writeFileSync(path.join(testLogsDir, 'app.log'), `${JSON.stringify(oldEntry)}\n`, 'utf8');
    automaticLogger.lastPurgeAt = Date.now();

    automaticLogger.info('first recent entry');
    expect(fs.readFileSync(path.join(testLogsDir, 'app.log'), 'utf8')).toContain('expired disk entry');
    automaticLogger.info('second recent entry');

    const diskContents = fs.readFileSync(path.join(testLogsDir, 'app.log'), 'utf8');
    expect(diskContents).not.toContain('expired disk entry');
    expect(diskContents).toContain('second recent entry');
  });

  test('reports local log persistence failures outside tests and rate limits repeats', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    process.env.NODE_ENV = 'production';

    try {
      testLogger.reportDiskFailure('write log entry', new Error('disk unavailable'));
      testLogger.reportDiskFailure('write log entry', new Error('disk unavailable'));
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toContain('disk unavailable');

      nowSpy.mockReturnValue(now + 60 * 1000 + 1);
      testLogger.reportDiskFailure('write log entry', new Error('disk unavailable again'));
      expect(errorSpy).toHaveBeenCalledTimes(2);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      nowSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test('does not emit disk failure warnings from the test environment', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    testLogger.reportDiskFailure('write log entry', new Error('test disk failure'));
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test('getLogStats returns counts and disk log file metadata', () => {
    testLogger.info('Info log');
    testLogger.error('Error log');
    testLogger.debug('Debug log');

    const stats = testLogger.getLogStats();
    expect(stats.levelCounts.INFO).toBe(1);
    expect(stats.levelCounts.ERROR).toBe(1);
    expect(stats.levelCounts.DEBUG).toBe(1);
    expect(stats.diskLogFiles.length).toBeGreaterThan(0);
  });

  test('handles disabled local disk logging gracefully', () => {
    const noDiskLogger = new LoggerService({
      isLocalLoggingEnabled: false,
    });
    const entry = noDiskLogger.info('In memory only log');
    expect(entry.message).toBe('In memory only log');
    const stats = noDiskLogger.getLogStats();
    expect(stats.isLocalLoggingEnabled).toBe(false);
    expect(stats.diskLogFiles).toEqual([]);

    const purgeReport = noDiskLogger.purgeExpiredLogs();
    expect(purgeReport.success).toBe(true);
  });

  test('clear method empties in-memory buffer', () => {
    testLogger.info('Test 1');
    testLogger.clear();
    expect(testLogger.inMemoryLogs.length).toBe(0);
  });

  test('default singleton logger instance works', () => {
    const entry = logger.info('Default logger test');
    expect(entry.level).toBe('INFO');
  });

  test('streams logs to console and does not persist to database in non-test environment', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const pool = require('../src/db/pool');
    const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      process.env.NODE_ENV = 'development';
      testLogger.info('Dev info', { detail: 'yes' });
      expect(consoleLogSpy).toHaveBeenCalled();

      testLogger.warn('Dev warn', { code: 1 });
      expect(consoleWarnSpy).toHaveBeenCalled();

      testLogger.error('Dev error', new Error('Fail'));
      expect(consoleErrorSpy).toHaveBeenCalled();
      // Application logs must NOT be stored in the database
      expect(querySpy).not.toHaveBeenCalled();

      // persistToDatabase returns a resolved promise and never queries the database
      const res = await testLogger.persistToDatabase({ id: 'legacy-1', level: 'ERROR' });
      expect(res).toBeUndefined();
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      querySpy.mockRestore();
      consoleLogSpy.mockRestore();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  test('isDbLoggingRateLimited and resetDbLoggingRateLimit helper methods behave correctly', () => {
    LoggerService.resetDbLoggingRateLimit();
    for (let i = 0; i < 5; i++) {
      expect(LoggerService.isDbLoggingRateLimited()).toBe(false);
    }
    expect(LoggerService.isDbLoggingRateLimited()).toBe(true);
    LoggerService.resetDbLoggingRateLimit();
    expect(LoggerService.isDbLoggingRateLimited()).toBe(false);
  });

  test('records database log sink failures to disk and throttles fallback diagnostics', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const initialTime = Date.now();
    let currentTime = initialTime;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentTime);

    try {
      process.env.NODE_ENV = 'production';
      const sourceEntry = {
        id: 'source-error-1',
        level: 'ERROR',
        category: 'AUTH',
        message: 'Authentication record failed',
        metadata: {},
      };

      testLogger.reportDatabaseFailure(new Error('Database sink failed for admin@example.com'), sourceEntry);
      testLogger.reportDatabaseFailure(new Error('Database sink failed for admin@example.com'), sourceEntry);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

      currentTime += 60 * 1000 + 1;
      testLogger.reportDatabaseFailure(new Error('Database sink failed for admin@example.com'), sourceEntry);
      currentTime += 60 * 1000 + 1;
      testLogger.reportDatabaseFailure(new Error('Synchronous database sink failure'), sourceEntry);
      currentTime += 60 * 1000 + 1;
      testLogger.reportDatabaseFailure('Non-error database sink failure', {
        ...sourceEntry,
        level: undefined,
        category: undefined,
        correlationId: 'sink-correlation-1',
      });

      const diagnostics = fs.readFileSync(path.join(testLogsDir, 'error.log'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(consoleErrorSpy).toHaveBeenCalledTimes(4);
      expect(diagnostics).toHaveLength(4);
      expect(diagnostics[0]).toEqual(expect.objectContaining({
        category: 'DATABASE_LOG_STORAGE',
        metadata: expect.objectContaining({
          operation: 'persist_critical_log',
          sourceCategory: 'AUTH',
          errorName: 'Error',
        }),
      }));
      expect(diagnostics[0].metadata.errorMessage).toContain('a***@example.com');
      expect(diagnostics[1].metadata.suppressedFailures).toBe(1);
      expect(diagnostics[2].metadata.errorMessage).toBe('Synchronous database sink failure');
      expect(diagnostics[3].metadata).toEqual(expect.objectContaining({
        sourceLevel: 'UNKNOWN',
        sourceCategory: 'SYSTEM',
        errorMessage: 'Non-error database sink failure',
      }));
      expect(diagnostics[3].correlationId).toBe('sink-correlation-1');
      expect(JSON.stringify(diagnostics)).not.toContain('admin@example.com');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      consoleErrorSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  test('does not report database sink fallback failures inside tests', () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      testLogger.reportDatabaseFailure(new Error('test database sink failure'), { category: 'TEST' });
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(testLogsDir, 'error.log'))).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test('handles readdirSync failure in getLogStats and directory resolution fallback', () => {
    const readdirSpy = jest.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw new Error('Disk unreadable');
    });
    try {
      const stats = testLogger.getLogStats();
      expect(stats.diskLogFiles).toEqual([]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  test('covers all remaining branches in createLogEntry, queryLogs, and directory fallback', () => {
    testLogger.info('With request ID', { requestId: 'req-456', ipAddress: '192.168.1.1' });

    // Test search branches in queryLogs
    testLogger.audit('Action for search', 'user@search.com', { detail: 'querymatch' }, 'SEARCH_CAT');
    const byUser = testLogger.queryLogs({ search: 'user@search' });
    expect(byUser.count).toBeGreaterThanOrEqual(1);

    const byCat = testLogger.queryLogs({ search: 'SEARCH_CAT' });
    expect(byCat.count).toBeGreaterThanOrEqual(1);

    const byMeta = testLogger.queryLogs({ search: 'querymatch' });
    expect(byMeta.count).toBeGreaterThanOrEqual(1);

    // Test resolveDefaultLogsDir catch block
    const origResolve = path.resolve;
    path.resolve = () => { throw new Error('resolve failed'); };
    try {
      expect(LoggerService.resolveDefaultLogsDir()).toBe('./logs');
    } finally {
      path.resolve = origResolve;
    }

    // Default arguments & branches
    testLogger.log('CUSTOM_LEVEL', 'Custom log');
    testLogger.createLogEntry('INFO', 'No meta');
    testLogger.audit('No extra', 'u@test.com');

    // Subdirectory in logs dir for purgeExpiredLogs
    fs.mkdirSync(path.join(testLogsDir, 'subfolder'), { recursive: true });
    testLogger.purgeExpiredLogs();

    // Bare persistToDatabase
    testLogger.persistToDatabase({ id: 'bare-1', level: 'ERROR', category: 'SYS', message: 'Bare error' });
  });

  test('isLocalEnvironment distinguishes between localhost and Cloudflare environments', () => {
    const prevWorkers = process.env.CLOUDFLARE_WORKERS;
    const prevPages = process.env.CF_PAGES;
    const prevCfEnv = globalThis.__CF_ENV__;

    try {
      delete process.env.CLOUDFLARE_WORKERS;
      delete process.env.CF_PAGES;
      delete globalThis.__CF_ENV__;
      expect(LoggerService.isLocalEnvironment()).toBe(true);

      // Cloudflare Workers flag
      process.env.CLOUDFLARE_WORKERS = 'true';
      expect(LoggerService.isLocalEnvironment()).toBe(false);
      delete process.env.CLOUDFLARE_WORKERS;

      // Cloudflare Pages flag
      process.env.CF_PAGES = '1';
      expect(LoggerService.isLocalEnvironment()).toBe(false);
      delete process.env.CF_PAGES;

      // Global CF binding
      globalThis.__CF_ENV__ = { D1: {} };
      expect(LoggerService.isLocalEnvironment()).toBe(false);

      // Cloudflare environment skips disk operations
      const cfLogger = new LoggerService({
        logsDir: testLogsDir,
        isLocalLoggingEnabled: true,
      });
      // writeToDisk should be a no-op under Cloudflare
      const writeSpy = jest.spyOn(fs, 'appendFileSync');
      cfLogger.writeToDisk({ level: 'INFO', message: 'Worker log' });
      expect(writeSpy).not.toHaveBeenCalled();
      writeSpy.mockRestore();

      // getLogStats and purgeExpiredLogs under Cloudflare
      const stats = cfLogger.getLogStats();
      expect(stats.diskLogFiles).toEqual([]);
      const purge = cfLogger.purgeExpiredLogs();
      expect(purge.diskFilesPurged).toBe(0);
    } finally {
      if (prevWorkers !== undefined) process.env.CLOUDFLARE_WORKERS = prevWorkers;
      else delete process.env.CLOUDFLARE_WORKERS;

      if (prevPages !== undefined) process.env.CF_PAGES = prevPages;
      else delete process.env.CF_PAGES;

      if (prevCfEnv !== undefined) globalThis.__CF_ENV__ = prevCfEnv;
      else delete globalThis.__CF_ENV__;
    }
  });
});
