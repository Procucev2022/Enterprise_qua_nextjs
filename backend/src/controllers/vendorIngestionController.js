// ==============================================================================
// VENDOR MASTER & PO DATA INGESTION CONTROLLER
// ==============================================================================
// Thin HTTP boundary over vendorIngestionService: log the request, call the
// service, shape the envelope. All authorisation, organisation scoping, step
// ordering and validation live in the service, so every route behaves the same
// regardless of which client called it.
//
// Note what these handlers never do: read an organizationId, a buyer id or a
// recipient email address from the request. Those are resolved server-side from
// the session. `req.params` supplies ids, and each one is checked against the
// caller's organisation inside the service before it is used.
// ==============================================================================

const vendorIngestionService = require('../services/vendorIngestionService');
const { logger } = require('../services/loggerService');

const LOG_CATEGORY = 'VENDOR_INGESTION_CONTROLLER';

/**
 * Map a service error onto a response.
 *
 * A VendorIngestionError is an expected outcome — a bad horizon, a step run out
 * of order, a session that is not the caller's — so it is logged at WARN and
 * answered with its own status and detail. Anything else is a real fault and goes
 * to the global error handler.
 */
function respondWithError(err, res, next, fallbackMessage) {
  if (err && err.name === 'VendorIngestionError') {
    logger.warn(
      `Vendor ingestion request rejected: ${err.message}`,
      { status: err.status, details: err.details },
      LOG_CATEGORY
    );
    return res.status(err.status).json({
      success: false,
      error: err.message,
      ...(err.details ? { fieldErrors: err.details } : {}),
    });
  }
  logger.error(fallbackMessage, err, LOG_CATEGORY);
  return next(err);
}

// ------------------------------------------------------------------------------
// SESSIONS
// ------------------------------------------------------------------------------

async function createSession(req, res, next) {
  try {
    logger.info('Vendor ingestion session requested', { user: req.user.email, body: Object.keys(req.body) }, LOG_CATEGORY);
    const session = await vendorIngestionService.createSession(req.user, req.body);
    return res.status(201).json({ success: true, data: session });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error creating vendor ingestion session');
  }
}

/**
 * The session to resume, or `{ session: null }` on a first visit.
 *
 * One handler serves both `GET /session` (latest) and `GET /session/:sessionId`
 * (a specific one), because the only difference is which session is loaded.
 */
async function getSession(req, res, next) {
  try {
    const state = await vendorIngestionService.getResumeState(req.user, req.params.sessionId);
    return res.json({ success: true, data: state });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error loading vendor ingestion session');
  }
}

async function updateTimeHorizon(req, res, next) {
  try {
    const result = await vendorIngestionService.updateSessionHorizon(req.user, req.params.sessionId, req.body);
    return res.json({
      success: true,
      data: result.session,
      poDataCleared: result.poDataCleared,
    });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error updating the ingestion time horizon');
  }
}

// ------------------------------------------------------------------------------
// UPLOADS
// ------------------------------------------------------------------------------

async function uploadVendorMaster(req, res, next) {
  try {
    logger.info(
      'Vendor master chunk received',
      { user: req.user.email, sessionId: req.params.sessionId, rows: Array.isArray(req.body.rows) ? req.body.rows.length : 0 },
      LOG_CATEGORY
    );
    const result = await vendorIngestionService.confirmVendorMaster(req.user, req.params.sessionId, {
      rows: req.body.rows,
      fileName: req.body.fileName,
      replaceExisting: req.body.replaceExisting === true,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error storing the vendor master');
  }
}

async function getVendorMasterPreview(req, res, next) {
  try {
    const parsedLimit = req.query && req.query.limit ? Number(req.query.limit) : 100;
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;
    const result = await vendorIngestionService.getVendorMasterPreview(req.user, req.params.sessionId, limit);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error loading the vendor master preview');
  }
}

async function uploadPoDump(req, res, next) {
  try {
    logger.info(
      'PO dump chunk received',
      { user: req.user.email, sessionId: req.params.sessionId, rows: Array.isArray(req.body.rows) ? req.body.rows.length : 0 },
      LOG_CATEGORY
    );
    const result = await vendorIngestionService.confirmPoDump(req.user, req.params.sessionId, {
      rows: req.body.rows,
      fileName: req.body.fileName,
      replaceExisting: req.body.replaceExisting === true,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error storing the PO dump');
  }
}

async function clearPoDump(req, res, next) {
  try {
    const result = await vendorIngestionService.clearSessionPoDump(req.user, req.params.sessionId);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error clearing the PO dump');
  }
}

// ------------------------------------------------------------------------------
// JOIN & AI
// ------------------------------------------------------------------------------

async function runJoin(req, res, next) {
  try {
    const result = await vendorIngestionService.runVendorPoJoin(req.user, req.params.sessionId);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error matching PO data to the vendor master');
  }
}

/**
 * Classify one batch.
 *
 * The client polls this until `done` is true. Batching rather than one long
 * request is what keeps the browser from waiting indefinitely on a large AI job
 * and lets progress survive a page close.
 */
async function categorizeBatch(req, res, next) {
  try {
    const result = await vendorIngestionService.processCategorizationBatch(req.user, req.params.sessionId, {
      batchSize: req.body ? req.body.batchSize : undefined,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error running AI categorisation');
  }
}

/**
 * Start the AI categorization as a background job and return it at once.
 *
 * The browser polls GET /:sessionId/jobs/:jobId for progress. This replaces the
 * batch loop for the wizard: the whole run, join included, happens server side.
 */
async function startCategorizationJob(req, res, next) {
  try {
    const job = await vendorIngestionService.startCategorizationJob(req.user, req.params.sessionId);
    return res.status(202).json({ success: true, data: { job } });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error starting the AI categorization job');
  }
}

/**
 * Execute vendor-PO join and AI category classification directly in a single request.
 * Returns the completed job, session status, and category mappings without polling.
 */
async function categorizeDirect(req, res, next) {
  try {
    const result = await vendorIngestionService.runDirectCategorization(req.user, req.params.sessionId);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error running direct AI categorization');
  }
}

async function reRunAi(req, res, next) {
  try {
    const result = await vendorIngestionService.reRunCategorization(
      req.user,
      req.params.sessionId,
      req.params.vendorRecordId
    );
    return res.json({ success: true, data: result.mapping });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error re-running AI categorisation');
  }
}

// ------------------------------------------------------------------------------
// REVIEW
// ------------------------------------------------------------------------------

async function listVendors(req, res, next) {
  try {
    const result = await vendorIngestionService.listMappings(req.user, req.params.sessionId, {
      status: req.query.status,
      confidence: req.query.confidence,
      hasPoHistory: req.query.hasPoHistory,
      search: req.query.search,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error listing ingestion vendors');
  }
}

async function reviewVendorCategory(req, res, next) {
  try {
    const result = await vendorIngestionService.reviewMapping(
      req.user,
      req.params.sessionId,
      req.params.vendorRecordId,
      req.body
    );
    return res.json({ success: true, data: result.mapping });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error saving the category review');
  }
}

async function getSegmentation(req, res, next) {
  try {
    const result = await vendorIngestionService.getCategorySegmentation(req.user, req.params.sessionId);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error grouping vendors by category');
  }
}

async function getCategories(req, res, next) {
  try {
    const result = await vendorIngestionService.getCategoryMaster(req.user);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error loading the category master');
  }
}

// ------------------------------------------------------------------------------
// DISPATCH
// ------------------------------------------------------------------------------

async function previewDispatch(req, res, next) {
  try {
    const result = await vendorIngestionService.previewDispatch(req.user, req.params.sessionId, req.body);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error previewing the email dispatch');
  }
}

async function sendDispatch(req, res, next) {
  try {
    logger.info(
      'Vendor ingestion dispatch requested',
      { user: req.user.email, sessionId: req.params.sessionId, template: req.body ? req.body.template : null },
      LOG_CATEGORY
    );
    const result = await vendorIngestionService.sendDispatch(req.user, req.params.sessionId, req.body);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error dispatching ingestion emails');
  }
}

async function retryDispatch(req, res, next) {
  try {
    const result = await vendorIngestionService.retryFailedDispatches(req.user, req.params.sessionId);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error retrying failed ingestion emails');
  }
}

async function getDispatchStatus(req, res, next) {
  try {
    const result = await vendorIngestionService.getDispatchStatus(req.user, req.params.sessionId, {
      status: req.query.status,
      limit: req.query.limit,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error loading dispatch status');
  }
}

// ------------------------------------------------------------------------------
// AUDIT & CROSS-SESSION READS
// ------------------------------------------------------------------------------

async function getAudit(req, res, next) {
  try {
    const result = await vendorIngestionService.getAuditTrail(req.user, {
      sessionId: req.query.sessionId,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error loading the ingestion audit trail');
  }
}

async function getAiLogs(req, res, next) {
  try {
    const result = await vendorIngestionService.getAiClassificationLogs(req.user, req.params.sessionId, {
      limit: req.query.limit,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error loading AI classification logs');
  }
}

/** Approved mappings across every session — consumed by the Vendor Summary screen. */
async function getApprovedMappings(req, res, next) {
  try {
    const parsedLimit = req.query && req.query.limit ? Number(req.query.limit) : null;
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 500;
    const result = await vendorIngestionService.getApprovedMappings(req.user, limit);
    return res.json({ success: true, data: result });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error loading approved category mappings');
  }
}

// ------------------------------------------------------------------------------
// LARGE FILE STREAMING & INGESTION JOBS
// ------------------------------------------------------------------------------

const largeFileIngestionService = require('../services/largeFileIngestionService');
const { VENDOR_INGESTION_CONFIG } = require('../config/constants');

/**
 * Buffer the incoming request body, capped at MAX_UPLOAD_BYTES.
 *
 * Cloudflare Workers has no persistent local disk (the previous
 * fs.createWriteStream-to-a-temp-file approach silently produced a file the
 * background job could never actually read back there), so the raw upload is
 * buffered here and handed to largeFileIngestionService to store in R2 —
 * same store RFQ attachments already use successfully on this deployment.
 * The cap keeps a single request from holding an unbounded buffer in memory;
 * see VENDOR_INGESTION_CONFIG.MAX_UPLOAD_BYTES for the sizing rationale.
 */
function bufferRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error(`Upload exceeds the ${maxBytes}-byte limit.`), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function streamUploadFile(req, res, next) {
  try {
    const sessionId = req.params.sessionId;
    const fileName = req.query.fileName || 'uploaded_data.csv';
    const jobType = req.query.type === 'PO_DUMP' ? 'PO_DUMP' : 'VENDOR_MASTER';

    const buffer = await bufferRequestBody(req, VENDOR_INGESTION_CONFIG.MAX_UPLOAD_BYTES);

    const job = await largeFileIngestionService.startIngestionJob({
      sessionUser: req.user,
      sessionId,
      fileBuffer: buffer,
      fileName,
      jobType,
    });
    return res.status(202).json({ success: true, data: { job } });
  } catch (err) {
    return respondWithError(err, res, next, 'Unexpected error handling file upload stream');
  }
}

async function startIngestionJob(req, res, next) {
  try {
    const sessionId = req.params.sessionId;
    const { rows, fileName, jobType } = req.body;
    const job = await largeFileIngestionService.startIngestionJob({
      sessionUser: req.user,
      sessionId,
      rows,
      fileName: fileName || (jobType === 'PO_DUMP' ? 'po_dump.xlsx' : 'vendor_master.xlsx'),
      jobType: jobType === 'PO_DUMP' ? 'PO_DUMP' : 'VENDOR_MASTER',
    });
    return res.status(202).json({ success: true, data: { job } });
  } catch (err) {
    return respondWithError(err, res, next, 'Failed to start ingestion job');
  }
}

async function getActiveJobStatus(req, res, next) {
  try {
    const job = await largeFileIngestionService.getJobStatus(
      req.user,
      req.params.sessionId,
      null,
      req.query.type || null
    );
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
    }
    return res.json({ success: true, data: { job } });
  } catch (err) {
    return respondWithError(err, res, next, 'Failed to retrieve active job status');
  }
}

async function getJobById(req, res, next) {
  try {
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
    }
    const job = await largeFileIngestionService.getJobStatus(
      req.user,
      req.params.sessionId,
      req.params.jobId
    );
    if (!job) {
      return res.status(404).json({ success: false, error: 'Ingestion job not found' });
    }
    return res.json({ success: true, data: { job } });
  } catch (err) {
    return respondWithError(err, res, next, 'Failed to retrieve job status');
  }
}

async function cancelIngestionJob(req, res, next) {
  try {
    const hasOptions = Boolean(req.body?.discardVendorMaster || req.body?.discardIncomplete);
    const args = [req.user, req.params.sessionId, req.body?.jobId || null];
    if (hasOptions) {
      args.push({
        discardVendorMaster: Boolean(req.body?.discardVendorMaster),
        discardIncomplete: Boolean(req.body?.discardIncomplete),
      });
    }
    const success = await largeFileIngestionService.cancelJob(...args);
    return res.json({ success: true, data: { cancelled: success } });
  } catch (err) {
    return respondWithError(err, res, next, 'Failed to cancel ingestion job');
  }
}

module.exports = {
  respondWithError,
  createSession,
  getSession,
  updateTimeHorizon,
  uploadVendorMaster,
  getVendorMasterPreview,
  uploadPoDump,
  clearPoDump,
  runJoin,
  categorizeBatch,
  startCategorizationJob,
  categorizeDirect,
  reRunAi,
  listVendors,
  reviewVendorCategory,
  getSegmentation,
  getCategories,
  previewDispatch,
  sendDispatch,
  retryDispatch,
  getDispatchStatus,
  getAudit,
  getAiLogs,
  getApprovedMappings,
  streamUploadFile,
  startIngestionJob,
  cancelIngestionJob,
  getActiveJobStatus,
  getJobById,
};
