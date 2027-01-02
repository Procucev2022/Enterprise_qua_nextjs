// Cloudflare Workers entry point for the existing Express app.
//
// Reuses src/app.js as-is (the Express app, without .listen()) via
// httpServerHandler, which bridges Workers' fetch(request) model to a real
// Node http.Server under nodejs_compat. See src/server.js for the
// Node/Render entry point this parallels — that one stays the source of
// truth for local dev and the current Render deploy; this file is additive.
import { httpServerHandler } from 'cloudflare:node';
import { env, waitUntil } from 'cloudflare:workers';

const WORKER_ENV_LOG_CATEGORY = 'WORKER_ENV';
const WORKER_ENV_LOG_MESSAGE = 'Failed to synchronize Cloudflare Worker bindings into process.env';
const WORKER_ENV_OPERATIONS = Object.freeze({
  MODULE_INITIALIZATION: 'worker_module_initialization',
  FETCH: 'worker_fetch',
  SCHEDULED: 'worker_scheduled',
});

async function logWorkerEnvironmentSyncFailure(operation, error) {
  try {
    const loggerModule = await import('./services/loggerService.js');
    const logger = loggerModule.logger || loggerModule.default?.logger;
    if (typeof logger?.error === 'function') {
      const normalizedError = error instanceof Error
        ? error
        : new Error('Worker binding synchronization failed with a non-Error value');
      logger.error(WORKER_ENV_LOG_MESSAGE, {
        operation,
        error: normalizedError,
        ...(error instanceof Error ? {} : { errorType: typeof error }),
      }, WORKER_ENV_LOG_CATEGORY);
      return;
    }
  } catch (loggingError) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'ERROR',
      category: WORKER_ENV_LOG_CATEGORY,
      message: WORKER_ENV_LOG_MESSAGE,
      operation,
      errorName: error instanceof Error ? error.name : typeof error,
      loggerErrorName: loggingError instanceof Error ? loggingError.name : typeof loggingError,
    }));
    return;
  }

  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: 'ERROR',
    category: WORKER_ENV_LOG_CATEGORY,
    message: WORKER_ENV_LOG_MESSAGE,
    operation,
    errorName: error instanceof Error ? error.name : typeof error,
  }));
}

// d1Bridge.js (required by the CommonJS backend, deep under app.js) cannot
// reach `env` itself: `require('cloudflare:workers')` at call time throws
// "Dynamic require of 'cloudflare:workers' is not supported" — the bundler
// only resolves cloudflare: specifiers through a static ESM import, and this
// is the only file in the backend that's real ESM. Every D1-ported query
// silently fell back to the pg pool because of this (queryD1 never ran; only
// the try/catch in getD1Binding swallowing the throw). Stashing the binding
// on globalThis here, once, lets d1Bridge.js read it synchronously without
// its own require/import of the virtual module.
globalThis.__CF_ENV__ = env;
if (env && typeof env === 'object') {
  try {
    for (const [k, v] of Object.entries(env)) {
      if ((typeof v === 'string' || typeof v === 'number') && (!process.env[k] || process.env[k] === '')) {
        process.env[k] = String(v);
      }
    }
  } catch (error) {
    await logWorkerEnvironmentSyncFailure(WORKER_ENV_OPERATIONS.MODULE_INITIALIZATION, error);
  }
}

// storeService.js's persistence writes are all fire-and-forget: `promise
// .catch(err => logger.error(...))`, never awaited by the caller, so the
// HTTP response doesn't wait on the DB write. That is fine on Node/Render,
// where the process just keeps running — but on Workers, once the response
// has been sent, an unawaited promise not passed to ctx.waitUntil() can be
// cancelled before it finishes, dropping the write entirely (confirmed live:
// a created RFQ never made it into D1). `waitUntil` imported here from
// cloudflare:workers works the same as ctx.waitUntil() but from anywhere,
// without threading `ctx` through Express — stashed on globalThis for the
// same require/import reason __CF_ENV__ is.
globalThis.__CF_WAIT_UNTIL__ = waitUntil;

// Load the CommonJS application only after the Worker bindings have been copied
// into process.env. Static ESM imports are evaluated before this module body, so
// the old imports froze GEMINI_CONFIG before GEMINI_API_KEY and timeout/model
// variables existed in the Worker runtime. That produced stale model chains and
// immediate aborts when an old deployment supplied 0/negative timeout values.
const appModule = await import('./app.js');
const emailGatewayModule = await import('./services/emailGatewayService.js');
const zohoReconciliationModule = await import('./services/zohoReconciliationService.js');
const zohoWebhookQueriesModule = await import('./db/zohoWebhookQueries.js');
const rfqChaserSchedulerModule = await import('./services/rfqChaserScheduler.js');
const eventOutboxModule = await import('./services/eventOutboxService.js');
const dailyRfqReportModule = await import('./services/dailyRfqReportService.js');
const portalDailyRfqSummaryModule = await import('./services/portalDailyRfqSummaryService.js');
const vendorStatSnapshotModule = await import('./db/vendorStatSnapshotQueries.js');
const vendorSearchTextModule = await import('./db/vendorSearchTextQueries.js');
const userSearchTextModule = await import('./db/userSearchTextQueries.js');
const app = appModule.default || appModule;
const emailGatewayService = emailGatewayModule.default || emailGatewayModule;
const zohoReconciliationService = zohoReconciliationModule.default || zohoReconciliationModule;
const zohoWebhookQueries = zohoWebhookQueriesModule.default || zohoWebhookQueriesModule;
const rfqChaserScheduler = rfqChaserSchedulerModule.default || rfqChaserSchedulerModule;
const eventOutboxService = eventOutboxModule.default || eventOutboxModule;
const dailyRfqReportService = dailyRfqReportModule.default || dailyRfqReportModule;
const portalDailyRfqSummaryService = portalDailyRfqSummaryModule.default || portalDailyRfqSummaryModule;
const vendorStatSnapshots = vendorStatSnapshotModule.default || vendorStatSnapshotModule;
const vendorSearchText = vendorSearchTextModule.default || vendorSearchTextModule;
const userSearchText = userSearchTextModule.default || userSearchTextModule;

const PORT = 4000;
app.listen(PORT);

const httpHandler = httpServerHandler({ port: PORT });

/**
 * Runs cron jobs one after another. Starting them together put all of their D1 queries into the same
 * ten-second window, and D1 rejected the burst as overloaded, which failed the jobs that most needed the
 * database. Each job still runs when an earlier one fails. The first failure is rethrown at the end, so the
 * invocation is still reported.
 */
async function runCronJobsInTurn(jobs) {
  let failure = null;
  for (const job of jobs) {
    try {
      await job();
    } catch (error) {
      if (failure === null) failure = { error };
    }
  }
  if (failure !== null) throw failure.error;
}

// server.js's bootstrapServer() (Node/Render only) starts both of these via
// setInterval — emailGatewayService.startPolling() (IMAP -> auto-RFQ
// ingestion) and zohoReconciliationService.startPolling() (payment-link
// reconciliation). worker.mjs never calls bootstrapServer(), and a
// setInterval wouldn't survive a Worker's request-scoped lifetime even if it
// did — Workers has no persistent background process to hold it. Cloudflare
// Cron Triggers (the `crons` array in wrangler.jsonc, wired to this
// `scheduled` export) are the platform's actual mechanism for periodic
// background work: each trigger fire is its own short-lived invocation that
// calls the same single-shot polling functions (pollBothInboxesOnce /
// reconcileOnce) and dispatches due D1-backed notification jobs.
async function scheduled(controller, workerEnv, ctx) {
  if (workerEnv && typeof workerEnv === 'object') {
    globalThis.__CF_ENV__ = workerEnv;
    try {
      for (const [k, v] of Object.entries(workerEnv)) {
        if (typeof v === 'string') {
          process.env[k] = v;
        }
      }
    } catch (error) {
      await logWorkerEnvironmentSyncFailure(WORKER_ENV_OPERATIONS.SCHEDULED, error);
    }
  }
  const cron = controller.cron;
  const isEmailGateway = cron === EMAIL_GATEWAY_CRON;
  const { default: storeService } = await import('./services/storeService.js');
  const loggerModule = await import('./services/loggerService.js');
  const logger = loggerModule.logger || loggerModule.default?.logger;
  // Hydration reads the working set from the database, so idle queue/cron ticks avoid full 8-table
  // loads unless a job/email path actually needs the in-memory store. Concurrent lazy callers share
  // one in-flight load.
  let hydratePromise = null;
  const hydrate = async () => {
    if (storeService.isHydratedFromDB) return;
    if (!hydratePromise) {
      hydratePromise = storeService.hydrateFromDB()
        .catch((err) => {
          if (logger?.error) {
            logger.error('Scheduled Worker state hydration failed', err, 'WORKER_CRON');
          } else {
            console.error('[CRON] hydration failed', err);
          }
        })
        .finally(() => {
          hydratePromise = null;
        });
    }
    await hydratePromise;
  };
  if (isEmailGateway) {
    // Poll inboxes first so a slow downstream queue job (outbox, chasers, comparisons)
    // cannot starve inbound RFQ / quote ingestion. Error isolation in runCronJobsInTurn
    // ensures a poll failure still lets all remaining cron jobs run.
    await runCronJobsInTurn([
      () => emailGatewayService.pollBothInboxesOnce(),
      () => eventOutboxService.dispatchScheduledEventOutboxJobs(),
      () => rfqChaserScheduler.dispatchDueChaserJobs(),
      () => rfqChaserScheduler.dispatchDueRFQComparisonJobs(),
      ...(typeof rfqChaserScheduler.dispatchDueV0BuyerQuotationJobs === 'function'
        ? [() => rfqChaserScheduler.dispatchDueV0BuyerQuotationJobs()]
        : []),
      ...(typeof rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs === 'function'
        ? [() => rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs()]
        : []),
      () => storeService.closeExpiredRFQsDurably(),
    ]);
    return;
  }
  if (cron === DAILY_RFQ_REPORT_CRON) {
    const scheduledTime = controller?.scheduledTime == null
      ? new Date()
      : new Date(controller.scheduledTime);
    // Housekeeping and whole-table aggregates run here, once a day at 00:30 UTC. The outbox purge
    // used to run every 10 minutes and read ~1,000 rows each time to find a day's expired rows. Each
    // vendor snapshot reads every vendor once, so KPI cards, the growth chart and directory category
    // totals stop doing it per request (db/vendorStatSnapshotQueries.js).
    await runCronJobsInTurn([
      async () => {
        await hydrate();
        await dailyRfqReportService.runScheduledDailyRfqReport(scheduledTime);
      },
      () => portalDailyRfqSummaryService.runScheduledPortalDailyRfqSummary(scheduledTime),
      () => eventOutboxService.purgeExpiredEventOutboxRows(),
      () => zohoWebhookQueries.purgeExpiredWebhookEvents(),
      () => vendorStatSnapshots.refreshVendorTotalsSnapshot(),
      () => vendorStatSnapshots.refreshVendorCategorySnapshot(),
    ]);
    return;
  }
  if (cron === ZOHO_RECONCILIATION_CRON) {
    // A vendor snapshot that is missing (a database the daily run has not reached yet) or too old
    // (a missed daily run) is written here, so KPI requests stop counting every vendor live within
    // ten minutes instead of at the next 00:30 UTC run. A usable snapshot costs one row read.
    // The vendor_search_text copy (migration 0055) then continues in small batches until it is
    // complete; after that each run costs one row read.
    await runCronJobsInTurn([
      () => zohoReconciliationService.reconcileOnce({ includePurge: false }),
      () => vendorStatSnapshots.refreshMissingVendorStatSnapshots(),
      () => vendorSearchText.backfillVendorSearchText(),
      () => userSearchText.backfillUserSearchText(),
    ]);
    return;
  }
  // Unrecognised cron pattern: run all rather than silently doing nothing,
  // so a wrangler.jsonc edit that adds/renames a trigger doesn't go quiet.
  await hydrate();
  await runCronJobsInTurn([
    () => emailGatewayService.pollBothInboxesOnce(),
    () => zohoReconciliationService.reconcileOnce(),
    () => rfqChaserScheduler.dispatchDueChaserJobs(),
    () => rfqChaserScheduler.dispatchDueRFQComparisonJobs(),
    ...(typeof rfqChaserScheduler.dispatchDueV0BuyerQuotationJobs === 'function'
      ? [() => rfqChaserScheduler.dispatchDueV0BuyerQuotationJobs()]
      : []),
    ...(typeof rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs === 'function'
      ? [() => rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs()]
      : []),
    () => eventOutboxService.dispatchScheduledEventOutboxJobs(),
    () => eventOutboxService.purgeExpiredEventOutboxRows(),
    () => storeService.closeExpiredRFQsDurably(),
    () => vendorStatSnapshots.refreshMissingVendorStatSnapshots(),
    () => vendorSearchText.backfillVendorSearchText(),
    () => userSearchText.backfillUserSearchText(),
  ]);
}

// Must match the `crons` entries in wrangler.jsonc exactly — Cloudflare
// passes the matched cron expression string back on `controller.cron`.
const EMAIL_GATEWAY_CRON = '* * * * *';
const ZOHO_RECONCILIATION_CRON = '*/10 * * * *';
const DAILY_RFQ_REPORT_CRON = '30 0 * * *';

const WORKER_CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Requested-With,Accept',
  'Access-Control-Expose-Headers': 'Content-Disposition',
});

const LOCAL_WORKER_ORIGINS = ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:4000'];

function resolveAllowedCorsOrigin(request) {
  const origin = request?.headers?.get?.('Origin');
  const configuredAllowlist = String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (configuredAllowlist.length === 0) return '*';
  if (!origin) return null;
  const effectiveAllowlist = [...LOCAL_WORKER_ORIGINS, ...configuredAllowlist];
  return effectiveAllowlist.includes(origin) ? origin : null;
}

function withWorkerCorsHeaders(response, request) {
  if (!(response instanceof Response)) return response;
  try {
    const headers = new Headers(response.headers);
    if (!headers.has('Access-Control-Allow-Origin')) {
      const allowedOrigin = resolveAllowedCorsOrigin(request);
      if (allowedOrigin) {
        headers.set('Access-Control-Allow-Origin', allowedOrigin);
      }
    }
    if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
    if (!headers.has('X-Frame-Options')) headers.set('X-Frame-Options', 'DENY');
    if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!headers.has('Access-Control-Allow-Methods')) {
      headers.set('Access-Control-Allow-Methods', WORKER_CORS_HEADERS['Access-Control-Allow-Methods']);
    }
    if (!headers.has('Access-Control-Allow-Headers')) {
      headers.set('Access-Control-Allow-Headers', WORKER_CORS_HEADERS['Access-Control-Allow-Headers']);
    }
    if (!headers.has('Access-Control-Expose-Headers')) {
      headers.set('Access-Control-Expose-Headers', WORKER_CORS_HEADERS['Access-Control-Expose-Headers']);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return response;
  }
}

const originalFetch = httpHandler.fetch;
httpHandler.fetch = async function (request, workerEnv, ctx) {
  if (workerEnv && typeof workerEnv === 'object') {
    globalThis.__CF_ENV__ = workerEnv;
    try {
      for (const [k, v] of Object.entries(workerEnv)) {
        if (typeof v === 'string') {
          process.env[k] = v;
        }
      }
    } catch (error) {
      await logWorkerEnvironmentSyncFailure(WORKER_ENV_OPERATIONS.FETCH, error);
    }
  }
  try {
    const response = await originalFetch.call(this, request, workerEnv, ctx);
    return withWorkerCorsHeaders(response, request);
  } catch (err) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'ERROR',
      category: WORKER_ENV_LOG_CATEGORY,
      message: 'Unhandled Worker fetch exception',
      errorName: err instanceof Error ? err.name : typeof err,
      errorMessage: err instanceof Error ? err.message : String(err),
      url: request?.url || null,
      method: request?.method || null,
    }));
    const allowedOrigin = resolveAllowedCorsOrigin(request);
    return new Response(JSON.stringify({
      success: false,
      error: 'The server encountered an unexpected error while processing your request. Please retry or upload smaller batches of files.',
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json',
        ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin } : {}),
        'Access-Control-Allow-Methods': WORKER_CORS_HEADERS['Access-Control-Allow-Methods'],
        'Access-Control-Allow-Headers': WORKER_CORS_HEADERS['Access-Control-Allow-Headers'],
        'Access-Control-Expose-Headers': WORKER_CORS_HEADERS['Access-Control-Expose-Headers'],
        'Cache-Control': 'no-store',
      },
    });
  }
};

httpHandler.scheduled = scheduled;

export default httpHandler;
