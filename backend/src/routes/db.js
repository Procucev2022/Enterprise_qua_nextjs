const express = require('express');
const router = express.Router();
const dbController = require('../controllers/dbController');
const { authenticate, optionalAuthenticate, requireRole } = require('../middleware/auth');

// Identity-database reachability (full record counts require an authenticated session).
router.get('/status', optionalAuthenticate, dbController.getDBStatus);

// Query cache / audit efficiency report (admin only).
router.get('/metrics', authenticate, requireRole('admin'), dbController.getDBMetrics);

module.exports = router;
