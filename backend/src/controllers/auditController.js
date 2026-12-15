const storeService = require('../services/storeService');
const pool = require('../db/pool');
const { VALIDATION_SCHEMAS, validatePayload } = require('../config/validationSchemas');
const { AUDIT_IMMUTABILITY_CONFIG } = require('../config/constants');
const { logger } = require('../services/loggerService');

function getAuditLogs(req, res, next) {
  const query = (req && req.query) || {};
  const hasFilters = Boolean(query.startDate || query.endDate || query.actor || query.search);
  const rawLimit = query.limit ? Number(query.limit) : null;
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;

  if (hasFilters) {
    const check = validatePayload(VALIDATION_SCHEMAS.auditQuery, {
      limit,
      startDate: query.startDate,
      endDate: query.endDate,
      actor: query.actor,
      search: query.search,
    });
    if (!check.isValid) {
      return res.status(400).json({ success: false, error: Object.values(check.errors)[0] });
    }
  }

  if (typeof storeService.getAuditLogsDurably === 'function' && (hasFilters || pool.hasStorage())) {
    logger.info('Fetching persisted cryptographic audit trail', { query, limit }, 'AUDIT_CONTROLLER');
    return storeService
      .getAuditLogsDurably({
        limit,
        startDate: query.startDate || null,
        endDate: query.endDate || null,
        actor: query.actor || null,
        search: query.search || null,
      })
      .then((result) => {
        res.json({ success: true, source: result.source, data: result.data });
      })
      .catch((err) => {
        logger.error('Error fetching persisted audit logs', err, 'AUDIT_CONTROLLER');
        next(err);
      });
  }

  try {
    logger.info('Fetching cryptographic audit trail', { query, limit }, 'AUDIT_CONTROLLER');
    const logs = storeService.getAuditLogs(limit);
    return res.json({ success: true, source: storeService.isHydratedFromDB ? 'persisted' : 'in_memory', data: logs });
  } catch (err) {
    logger.error('Error fetching audit logs', err, 'AUDIT_CONTROLLER');
    return next(err);
  }
}

async function verifyIntegrity(req, res, next) {
  try {
    logger.info('Running persisted SHA-256 audit-chain verification', {}, 'AUDIT_CONTROLLER');
    const report = await storeService.verifyAuditIntegrityDurably();
    res.json({ success: true, report });
  } catch (err) {
    logger.error('Error verifying audit trail integrity', err, 'AUDIT_CONTROLLER');
    next(err);
  }
}

function rejectDelete(req, res) {
  logger.warn('Rejected attempt to delete immutable audit logs', {
    actorEmail: req.user?.email || null,
    targetId: req.params?.id || null,
  }, 'AUDIT_CONTROLLER');
  return res.status(405).json({
    success: false,
    code: AUDIT_IMMUTABILITY_CONFIG.DELETE_FORBIDDEN_CODE,
    error: AUDIT_IMMUTABILITY_CONFIG.DELETE_FORBIDDEN_MESSAGE,
  });
}

module.exports = {
  getAuditLogs,
  verifyIntegrity,
  rejectDelete,
};
