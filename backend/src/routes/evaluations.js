const express = require('express');
const router = express.Router();
const evaluationController = require('../controllers/evaluationController');
const { authenticate, requireRole } = require('../middleware/auth');

router.get('/', authenticate, requireRole('admin', 'category_manager', 'buyer', 'vendor'), evaluationController.getEvaluations);
router.get('/quota', authenticate, requireRole('admin', 'category_manager', 'buyer'), evaluationController.getBuyerEvaluationQuota);
router.get('/pending-review-count', authenticate, requireRole('admin', 'category_manager'), evaluationController.getPendingEvaluationReviewCount);
router.get('/requests', authenticate, requireRole('admin', 'category_manager'), evaluationController.getEvaluationRequests);
router.post('/analyze-documents', authenticate, requireRole('admin', 'category_manager', 'vendor'), evaluationController.analyzeDocuments);
router.get('/:id/documents/:docId', authenticate, requireRole('admin', 'category_manager', 'vendor', 'buyer'), evaluationController.downloadEvaluationDocument);
router.patch('/:id/evidence/:refId/override', authenticate, requireRole('admin', 'category_manager'), evaluationController.overrideEvidence);
router.patch('/:id/criteria/:refId/review', authenticate, requireRole('admin', 'category_manager'), evaluationController.reviewCriterionRemark);
router.post('/', authenticate, evaluationController.createEvaluation);

module.exports = router;
