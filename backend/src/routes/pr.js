'use strict';

const express = require('express');
const router = express.Router();
const prController = require('../controllers/prController');
const { authenticate, requireRole } = require('../middleware/auth');

const PR_ROLES = ['buyer', 'category_manager', 'admin'];
const PR_APPROVER_ROLES = ['buyer', 'category_manager', 'admin'];

router.get('/', authenticate, requireRole(...PR_ROLES), prController.listPrs);
router.post('/', authenticate, requireRole(...PR_ROLES), prController.createPr);
router.get('/:id', authenticate, requireRole(...PR_ROLES), prController.getPrById);
router.put('/:id', authenticate, requireRole(...PR_ROLES), prController.updatePr);
router.post('/:id/submit', authenticate, requireRole(...PR_ROLES), prController.submitPr);
router.post('/:id/approve', authenticate, requireRole(...PR_APPROVER_ROLES), prController.approvePr);
router.post('/:id/reject', authenticate, requireRole(...PR_APPROVER_ROLES), prController.rejectPr);
router.post('/:id/return', authenticate, requireRole(...PR_APPROVER_ROLES), prController.returnPr);
router.post('/:id/cancel', authenticate, requireRole(...PR_ROLES), prController.cancelPr);
router.post('/:id/convert-to-rfq', authenticate, requireRole(...PR_ROLES), prController.convertToRfq);

module.exports = router;
