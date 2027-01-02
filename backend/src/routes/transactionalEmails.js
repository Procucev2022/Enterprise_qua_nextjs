const express = require('express');
const router = express.Router();
const transactionalEmailController = require('../controllers/transactionalEmailController');
const { authenticate, requireRole } = require('../middleware/auth');

// Listing & preview endpoints (authenticated enterprise actors only)
router.get('/templates', authenticate, requireRole('admin', 'category_manager', 'buyer'), transactionalEmailController.listTemplates);
router.get('/templates/:id', authenticate, requireRole('admin', 'category_manager', 'buyer'), transactionalEmailController.getTemplateById);
router.post('/preview', authenticate, requireRole('admin', 'category_manager', 'buyer'), transactionalEmailController.previewTemplate);

// Dispatch endpoint (gated to authenticated enterprise actors)
router.post('/send', authenticate, requireRole('admin', 'category_manager', 'buyer'), transactionalEmailController.sendTemplate);

module.exports = router;
