// ==============================================================================
// USER LOGIN LOGS CONTROLLER
// ==============================================================================
// Exposes API handlers for category managers and administrators to view
// real-time session telemetry, login/logout timelines, and engagement metrics.
// ==============================================================================

const loginLogsQueries = require('../db/loginLogsQueries');
const pool = require('../db/pool');
const { AUTH_MESSAGES, VALIDATION_SCHEMAS, validatePayload } = require('../config/constants');
const { logger } = require('../services/loggerService');

/**
 * List login logs with optional filtering.
 */
async function listLogs(req, res) {
  try {
    const query = req.query || {};
    const { userType, role, portal, status, search, startDate, endDate, dateRangePreset, page, limit } = query;
    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.loginLogsQuery, {
      userType,
      role,
      portal,
      status,
      search,
      startDate,
      endDate,
      dateRangePreset,
      page: page !== undefined ? Number(page) : undefined,
      limit: limit !== undefined ? Number(limit) : undefined,
    });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const callerRole = String(req.user?.role || '').toLowerCase().trim();
    const excludeRoles = callerRole === 'category_manager' ? ['admin'] : undefined;

    const result = await loginLogsQueries.listLoginLogs({
      userType,
      role,
      portal,
      excludeRoles,
      status,
      search,
      startDate,
      endDate,
      dateRangePreset,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 50,
      syncDb: pool.hasStorage(),
    });

    return res.json({
      success: true,
      logs: result.logs,
      total: result.total,
      page: result.page,
      totalPages: result.totalPages,
    });
  } catch (err) {
    logger.error('loginLogsController: listLogs failed', { error: err.message }, 'LOGIN_LOGS_CONTROLLER');
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve login session logs',
    });
  }
}

/**
 * Get summary metrics for the real-time login logs dashboard.
 */
async function getSummary(req, res) {
  try {
    const summary = await loginLogsQueries.getLoginLogsSummary();
    return res.json({
      success: true,
      summary,
    });
  } catch (err) {
    logger.error('loginLogsController: getSummary failed', { error: err.message }, 'LOGIN_LOGS_CONTROLLER');
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve login logs summary',
    });
  }
}

/**
 * Record a login or logout event for the authenticated session. The identity comes
 * from req.user, and the network details come from the request. Client-supplied
 * identity fields are ignored.
 */
async function recordEvent(req, res) {
  try {
    const user = req.user;
    if (!user || !user.email) {
      return res.status(401).json({ success: false, error: AUTH_MESSAGES.NO_SESSION_TOKEN });
    }

    const userUuid = user.uuid || user.id || null;

    if (req.body?.type === 'logout') {
      const entry = await loginLogsQueries.recordLogoutLog({
        email: user.email,
        userUuid,
        logoutReason: req.body.logoutReason,
      });
      return res.json({ success: true, entry });
    }

    const callerRole = String(req.user?.role || '').toLowerCase().trim();
    const resolvedRole = loginLogsQueries.normalizeUserType(user.role) || callerRole || null;
    const entry = await loginLogsQueries.recordLoginLog({
      email: user.email,
      userId: userUuid,
      userName: user.fullName || user.name || null,
      fullName: user.fullName || user.name || null,
      userType: user.role,
      role: resolvedRole,
      portal: resolvedRole,
      ipAddress: req.ip || null,
      userAgent: req.headers?.['user-agent'] || null,
    });

    return res.status(201).json({ success: true, entry });
  } catch (err) {
    logger.error('loginLogsController: recordEvent failed', { error: err.message }, 'LOGIN_LOGS_CONTROLLER');
    if (err?.code === 'VALIDATION_FAILED') {
      return res.status(400).json({ success: false, error: err.message });
    }
    return res.status(500).json({
      success: false,
      error: 'Failed to record session log event',
    });
  }
}

module.exports = {
  listLogs,
  getSummary,
  recordEvent,
};
