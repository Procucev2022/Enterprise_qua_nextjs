// ==============================================================================
// SCORECARD CONTROLLER
// ==============================================================================
// REST API handlers for executive and team performance tracking across
// Operations, Revenue, and Sales pillars in the Action Center.
// ==============================================================================

const scorecardQueries = require('../db/scorecardQueries');
const { PERSISTENCE_MESSAGES } = require('../config/constants');
const { logger } = require('../services/loggerService');

/**
 * GET /api/scorecard
 */
async function getScorecard(req, res) {
  try {
    const {
      period = 'this_month',
      startDate,
      endDate,
      project = 'all',
      pillar = 'all',
      executiveId,
    } = req.query;

    const data = await scorecardQueries.getScorecardData({
      period,
      startDate,
      endDate,
      project,
      pillar,
      executiveId,
    });

    return res.json({ success: true, data });
  } catch (err) {
    logger.error('Failed to retrieve scorecard performance data', err, 'SCORECARD_CONTROLLER');
    if (err?.code === 'PERSISTENCE_UNAVAILABLE') {
      return res.status(503).json({ success: false, error: PERSISTENCE_MESSAGES.DATABASE_UNAVAILABLE, retryable: true });
    }
    if (err?.code === 'VALIDATION_FAILED') {
      return res.status(400).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: 'Failed to retrieve scorecard performance analytics.' });
  }
}

function handleRosterError(res, err, action) {
  logger.error(`Failed to ${action} scorecard roster member`, err, 'SCORECARD_CONTROLLER');
  if (err?.code === 'PERSISTENCE_UNAVAILABLE') {
    return res.status(503).json({ success: false, error: PERSISTENCE_MESSAGES.DATABASE_UNAVAILABLE, retryable: true });
  }
  if (err?.code === 'VALIDATION_FAILED') {
    return res.status(400).json({ success: false, error: err.message });
  }
  if (err?.code === 'CONFLICT') {
    return res.status(409).json({ success: false, error: err.message });
  }
  if (err?.code === 'NOT_FOUND') {
    return res.status(404).json({ success: false, error: err.message });
  }
  return res.status(500).json({ success: false, error: `Failed to ${action} scorecard roster member.` });
}

/**
 * POST /api/scorecard/roster
 */
async function addRosterMember(req, res) {
  try {
    const { name, role = null, email = null, existingId = null } = req.body || {};
    logger.info('Adding member to scorecard roster', { actor: req.user?.email, name }, 'SCORECARD_CONTROLLER');
    const result = await scorecardQueries.addScorecardRosterMember({ name, role, email, existingId });
    return res.status(result.restored ? 200 : 201).json({ success: true, data: result });
  } catch (err) {
    return handleRosterError(res, err, 'add');
  }
}

/**
 * DELETE /api/scorecard/roster/:memberId
 */
async function removeRosterMember(req, res) {
  try {
    const memberId = String(req.params?.memberId || '').trim();
    logger.info('Removing member from scorecard roster', { actor: req.user?.email, memberId }, 'SCORECARD_CONTROLLER');
    const result = await scorecardQueries.removeScorecardRosterMember(memberId);
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return handleRosterError(res, err, 'remove');
  }
}

module.exports = {
  getScorecard,
  addRosterMember,
  removeRosterMember,
};
