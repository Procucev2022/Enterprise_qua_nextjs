const request = require('supertest');
const app = require('../src/app');
const { logger } = require('../src/services/loggerService');
const { logErrorResolver } = require('../src/services/logErrorResolver');
const { performanceOptimizer } = require('../src/services/performanceOptimizer');
const logsController = require('../src/controllers/logsController');
const { CLIENT_LOG_LIMITS } = require('../src/config/validationSchemas');
const { authHeader } = require('./testHelpers');

describe('Backend Logs Controller & Endpoints Suite', () => {
  beforeEach(() => {
    logger.clear();
  });

  test('every /api/logs endpoint except POST / requires an admin session', async () => {
    const unauth = await request(app).get('/api/logs');
    expect(unauth.statusCode).toBe(401);

    const nonAdmin = await request(app).get('/api/logs').set(authHeader('buyer'));
    expect(nonAdmin.statusCode).toBe(403);
  });

  test('POST /api/logs (the client-side logging beacon) accepts any authenticated role, not just admin', async () => {
    const unauth = await request(app).post('/api/logs').send({ message: 'no token' });
    expect(unauth.statusCode).toBe(401);

    const nonAdmin = await request(app).post('/api/logs').set(authHeader('buyer')).send({ message: 'buyer client log' });
    expect(nonAdmin.statusCode).toBe(201);
    expect(nonAdmin.body.success).toBe(true);
  });

  test('GET /api/logs returns queried logs and accepts filtering parameters and default query', async () => {
    logger.info('System boot completed', { version: '2.0.0' }, 'BOOT');
    logger.error('Failed API call', new Error('Timeout'), 'API');
    logger.audit('Vendor modified', 'admin@procucev.com');

    // Default call without query parameters
    const resAll = await request(app).get('/api/logs').set(authHeader('admin')).expect(200);
    expect(resAll.body.success).toBe(true);
    expect(resAll.body.total).toBe(3);

    // Query with all filters including limit and offset
    const resFiltered = await request(app)
      .get('/api/logs?level=ERROR&category=API&search=Timeout&limit=10&offset=0')
      .set(authHeader('admin'))
      .expect(200);
    expect(resFiltered.body.success).toBe(true);
    expect(resFiltered.body.count).toBe(1);
    expect(resFiltered.body.logs[0].level).toBe('ERROR');

    // Query with only search and from/to
    const resDates = await request(app)
      .get('/api/logs?from=2026-01-01&to=2026-12-31')
      .set(authHeader('admin'))
      .expect(200);
    expect(resDates.body.success).toBe(true);
  });

  test('POST /api/logs ingests valid log entries and rejects empty message', async () => {
    // Missing message
    const resBad = await request(app)
      .post('/api/logs')
      .set(authHeader('admin'))
      .send({ level: 'INFO', category: 'UI' })
      .expect(400);
    expect(resBad.body.success).toBe(false);
    expect(resBad.body.details.message).toMatch(/required/i);

    // Valid log with default level, category, and metadata
    const resDefaults = await request(app)
      .post('/api/logs')
      .set(authHeader('admin'))
      .send({ message: 'Default log test' })
      .expect(201);
    expect(resDefaults.body.success).toBe(true);
    expect(resDefaults.body.data.level).toBe('INFO');
    expect(resDefaults.body.data.category).toBe('FRONTEND');

    // Valid log with custom values
    const resGood = await request(app)
      .post('/api/logs')
      .set(authHeader('admin'))
      .send({
        level: 'WARN',
        message: 'User clicked dispatch RFQ button',
        category: 'BUYER_UI',
        metadata: { rfqNumber: 'RFQ-2026-00450', mode: 'mode_3' },
        stackTrace: 'Error: request failed\n    at submit (frontend/app.ts:22:1)',
      })
      .expect(201);
    expect(resGood.body.success).toBe(true);
    expect(resGood.body.data.message).toBe('User clicked dispatch RFQ button');
    expect(resGood.body.data.category).toBe('BUYER_UI');
    expect(resGood.body.data.stackTrace).toContain('frontend/app.ts:22:1');

    // Frontend entries go to the console only: the admin log list never holds them.
    const frontendMessages = ['Default log test', 'User clicked dispatch RFQ button'];
    expect(logger.inMemoryLogs.some((entry) => frontendMessages.includes(entry.message))).toBe(false);
    const listed = await request(app).get('/api/logs?limit=500').set(authHeader('admin')).expect(200);
    expect(listed.body.logs.some((entry) => frontendMessages.includes(entry.message))).toBe(false);

    const oversizedStack = await request(app)
      .post('/api/logs')
      .set(authHeader('admin'))
      .send({ message: 'Oversized stack trace', stackTrace: 'x'.repeat(CLIENT_LOG_LIMITS.STACK_TRACE_LENGTH + 1) })
      .expect(400);
    expect(oversizedStack.body.details.stackTrace).toMatch(/must not exceed/i);
  });

  test('POST /api/logs/purge triggers log purge mechanism with and without body', async () => {
    logger.info('Log entry to purge');
    const res1 = await request(app)
      .post('/api/logs/purge')
      .set(authHeader('admin'))
      .send({ maxAgeDays: 30 })
      .expect(200);
    expect(res1.body.success).toBe(true);
    expect(res1.body.report.success).toBe(true);

    const res2 = await request(app)
      .post('/api/logs/purge')
      .set(authHeader('admin'))
      .send()
      .expect(200);
    expect(res2.body.success).toBe(true);
  });

  test('GET /api/logs/stats returns structured statistics of logs and disk storage', async () => {
    logger.info('Info log');
    logger.warn('Warn log');
    logger.error('Error log');

    const res = await request(app).get('/api/logs/stats').set(authHeader('admin')).expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.stats.totalLogs).toBe(3);
    expect(res.body.stats.levelCounts.INFO).toBe(1);
    expect(res.body.stats.levelCounts.WARN).toBe(1);
    expect(res.body.stats.levelCounts.ERROR).toBe(1);
  });

  test('GET /api/logs/diagnose and POST /api/logs/auto-resolve diagnose and resolve log errors', async () => {
    const resDiag = await request(app).get('/api/logs/diagnose').set(authHeader('admin')).expect(200);
    expect(resDiag.body.success).toBe(true);
    expect(Array.isArray(resDiag.body.issues)).toBe(true);

    // Auto resolve all
    const resResolveAll = await request(app).post('/api/logs/auto-resolve').set(authHeader('admin')).send({}).expect(200);
    expect(resResolveAll.body.success).toBe(true);
    expect(resResolveAll.body.report).toBeDefined();

    // Auto resolve specific action
    const resResolveAction = await request(app)
      .post('/api/logs/auto-resolve')
      .set(authHeader('admin'))
      .send({ action: 'OPTIMIZE_QUERY_CACHE' })
      .expect(200);
    expect(resResolveAction.body.success).toBe(true);
    expect(resResolveAction.body.remediation.actionType).toBe('OPTIMIZE_QUERY_CACHE');
  });

  test('GET /api/logs/performance and POST /api/logs/performance/optimize audit and optimize performance', async () => {
    const resPerf = await request(app).get('/api/logs/performance').set(authHeader('admin')).expect(200);
    expect(resPerf.body.success).toBe(true);
    expect(resPerf.body.audit).toBeDefined();

    // Standard optimization (no body)
    const resOptDefault = await request(app).post('/api/logs/performance/optimize').set(authHeader('admin')).send().expect(200);
    expect(resOptDefault.body.success).toBe(true);
    expect(resOptDefault.body.result.status).toBe('OPTIMIZED');

    // Level optimization (with body)
    const resOptAggressive = await request(app)
      .post('/api/logs/performance/optimize')
      .set(authHeader('admin'))
      .send({ level: 'aggressive' })
      .expect(200);
    expect(resOptAggressive.body.success).toBe(true);
    expect(resOptAggressive.body.result.level).toBe('aggressive');
  });

  test('direct controller function calls with null/empty parameters cover all optional branches', async () => {
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();

    // 1. getLogs without query
    logsController.getLogs({}, res, next);
    expect(res.json).toHaveBeenCalled();

    // 2. createLog with empty object
    logsController.createLog({}, res, next);
    expect(res.status).toHaveBeenCalledWith(400);

    // 3. purgeLogs without body
    logsController.purgeLogs({}, res, next);
    expect(res.json).toHaveBeenCalled();

    // 4. autoResolveLogErrors with null body
    await logsController.autoResolveLogErrors({}, res, next);
    expect(res.json).toHaveBeenCalled();

    // 5. optimizePerformance with null body
    logsController.optimizePerformance({}, res, next);
    expect(res.json).toHaveBeenCalled();
  });

  test('error handler branches when unexpected exception is thrown in logsController methods', async () => {
    // 1. getLogs error
    const origQueryLogs = logger.queryLogs;
    logger.queryLogs = () => {
      throw new Error('Unexpected Query Failure');
    };
    const resGet = await request(app).get('/api/logs').set(authHeader('admin')).expect(500);
    expect(resGet.body.success).toBe(false);
    expect(resGet.body.error).toBe('Internal Server Error');
    logger.queryLogs = origQueryLogs;

    // 2. createLog error
    const origLogToConsoleOnly = logger.logToConsoleOnly;
    logger.logToConsoleOnly = () => {
      throw new Error('Unexpected Create Failure');
    };
    const resCreate = await request(app).post('/api/logs').set(authHeader('admin')).send({ message: 'Valid message' }).expect(500);
    expect(resCreate.body.success).toBe(false);
    expect(resCreate.body.error).toBe('Internal Server Error');
    logger.logToConsoleOnly = origLogToConsoleOnly;

    // 3. purgeLogs error
    const origPurge = logger.purgeExpiredLogs;
    logger.purgeExpiredLogs = () => {
      throw new Error('Unexpected Purge Failure');
    };
    const resPurge = await request(app).post('/api/logs/purge').set(authHeader('admin')).send().expect(500);
    expect(resPurge.body.success).toBe(false);
    expect(resPurge.body.error).toBe('Internal Server Error');
    logger.purgeExpiredLogs = origPurge;

    // 4. getLogStats error
    const origStats = logger.getLogStats;
    logger.getLogStats = () => {
      throw new Error('Unexpected Stats Failure');
    };
    const resStats = await request(app).get('/api/logs/stats').set(authHeader('admin')).expect(500);
    expect(resStats.body.success).toBe(false);
    expect(resStats.body.error).toBe('Internal Server Error');
    logger.getLogStats = origStats;

    // 5. diagnoseLogErrors error
    const origDiag = logErrorResolver.diagnoseErrors;
    logErrorResolver.diagnoseErrors = () => {
      throw new Error('Unexpected Diagnose Failure');
    };
    const resDiagErr = await request(app).get('/api/logs/diagnose').set(authHeader('admin')).expect(500);
    expect(resDiagErr.body.error).toBe('Internal Server Error');
    logErrorResolver.diagnoseErrors = origDiag;

    // 6. autoResolveLogErrors error
    const origAutoResolve = logErrorResolver.autoResolveAll;
    logErrorResolver.autoResolveAll = () => {
      throw new Error('Unexpected AutoResolve Failure');
    };
    const resAutoResolveErr = await request(app).post('/api/logs/auto-resolve').set(authHeader('admin')).send().expect(500);
    expect(resAutoResolveErr.body.error).toBe('Internal Server Error');
    logErrorResolver.autoResolveAll = origAutoResolve;

    // 7. getPerformanceAudit error
    const origAudit = performanceOptimizer.auditPerformance;
    performanceOptimizer.auditPerformance = () => {
      throw new Error('Unexpected Perf Audit Failure');
    };
    const resAuditErr = await request(app).get('/api/logs/performance').set(authHeader('admin')).expect(500);
    expect(resAuditErr.body.error).toBe('Internal Server Error');
    performanceOptimizer.auditPerformance = origAudit;

    // 8. optimizePerformance error
    const origOpt = performanceOptimizer.optimizePerformance;
    performanceOptimizer.optimizePerformance = () => {
      throw new Error('Unexpected Optimize Failure');
    };
    const resOptErr = await request(app).post('/api/logs/performance/optimize').set(authHeader('admin')).send().expect(500);
    expect(resOptErr.body.error).toBe('Internal Server Error');
    performanceOptimizer.optimizePerformance = origOpt;
  });
});

describe('Auto-resolve reports only remediation that really ran', () => {
  const pool = require('../src/db/pool');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('an unsupported action is refused with 400 and is not recorded as applied', async () => {
    const before = logErrorResolver.getRemediationHistory().length;

    const res = await request(app)
      .post('/api/logs/auto-resolve')
      .set(authHeader('admin'))
      .send({ action: 'VALIDATE_SCHEMA_CLIENT_COMPATIBILITY' })
      .expect(400);

    expect(res.body.success).toBe(false);
    expect(res.body.remediation).toMatchObject({ status: 'not_supported', success: false });
    expect(res.body.remediation.message).not.toMatch(/Validated schema stability/i);
    expect(logErrorResolver.getRemediationHistory().length).toBe(before);
  });

  test('a supported action whose database did not answer is reported as a failure with 503', async () => {
    jest.spyOn(pool, 'checkDatabaseHealth').mockResolvedValue({ isConnected: false, errorMessage: 'connection refused' });

    const res = await request(app)
      .post('/api/logs/auto-resolve')
      .set(authHeader('admin'))
      .send({ action: 'RECONNECT_POOL_AND_INVALIDATE_CACHE' })
      .expect(503);

    expect(res.body.success).toBe(false);
    expect(res.body.remediation).toMatchObject({ status: 'failed', success: false });
  });
});
