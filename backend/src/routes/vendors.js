const express = require('express');
const router = express.Router();
const vendorController = require('../controllers/vendorController');
const vendorUploadHistoryController = require('../controllers/vendorUploadHistoryController');
const accountDocumentController = require('../controllers/accountDocumentController');
const { authenticate, requireRole, requireVendorDirectorySession } = require('../middleware/auth');

router.get('/', authenticate, requireRole('admin', 'category_manager', 'buyer'), vendorController.getVendors);
router.post('/', authenticate, vendorController.createVendor);
router.get('/upload-history', authenticate, requireRole('admin', 'category_manager', 'buyer'), vendorUploadHistoryController.getUploadHistory);
router.post('/upload-history', authenticate, requireRole('admin', 'category_manager', 'buyer'), vendorUploadHistoryController.createUploadHistory);
router.delete('/upload-history/:id', authenticate, requireRole('admin', 'category_manager', 'buyer'), vendorUploadHistoryController.deleteUploadHistory);
router.post('/bulk-import', authenticate, vendorController.bulkImportVendors);
router.post('/bulk-import/invitations', authenticate, vendorController.sendBulkImportInvitations);
router.post('/bulk-delete', authenticate, requireRole('admin', 'category_manager', 'buyer'), vendorController.bulkDeleteVendors);
router.post('/bulk-status', authenticate, vendorController.bulkUpdateVendorStatus);
router.get('/credit-history', authenticate, requireRole('admin', 'category_manager', 'buyer', 'vendor'), vendorController.getCreditHistory);
router.get('/rfq-credits', authenticate, requireRole('admin', 'category_manager', 'buyer', 'vendor'), vendorController.getVendorRfqCredits);
router.get('/presence', authenticate, requireRole('admin', 'category_manager', 'buyer', 'vendor'), vendorController.getVendorsPresence);
router.post('/heartbeat', authenticate, requireRole('vendor'), vendorController.recordVendorHeartbeat);
router.get('/bulk-import/:sessionId', authenticate, vendorController.getBulkImportSessionStatus);
// Protected Vendor Directory — Category Manager or Admin with active directory session only.
router.get('/public', authenticate, requireRole('admin', 'category_manager'), requireVendorDirectorySession, vendorController.getPublicVendors);
router.get('/public/filters', authenticate, requireRole('admin', 'category_manager'), requireVendorDirectorySession, vendorController.getPublicVendorFilters);
router.get('/public/:id', authenticate, requireRole('admin', 'category_manager'), requireVendorDirectorySession, vendorController.getPublicVendorById);

router.get('/subscription-pricing', vendorController.getSubscriptionPricing);
router.get('/buyer-dashboard-summary', authenticate, requireRole('admin', 'category_manager', 'buyer'), vendorController.getBuyerDashboardVendorSummary);
router.get('/kpi-stats', authenticate, requireRole('admin', 'category_manager'), vendorController.getSellerDirectoryKPIStats);
router.get('/analytics', authenticate, requireRole('admin', 'category_manager'), vendorController.getSellerDirectoryKPIStats);
router.get('/subscription-vendors', authenticate, requireRole('admin', 'category_manager'), vendorController.getSubscriptionVendorsModal);
router.get('/:id/rfq-credits', authenticate, requireRole('admin', 'category_manager', 'buyer', 'vendor'), vendorController.getVendorRfqCredits);
router.get('/:id', authenticate, requireRole('admin', 'category_manager', 'buyer', 'vendor'), vendorController.getVendorById);
router.put('/:id', authenticate, vendorController.updateVendor);
router.patch('/:id/status', authenticate, vendorController.updateVendorStatus);
router.post('/:id/status', authenticate, vendorController.updateVendorStatus);
router.delete('/:id', authenticate, requireRole('admin', 'category_manager', 'buyer'), vendorController.deleteVendor);
router.post('/:id/rating-revision', authenticate, vendorController.reviseRating);
router.post('/:id/request-evaluation', authenticate, vendorController.requestEvaluation);
router.put('/:id/categories', authenticate, vendorController.updateCategories);
router.put('/:id/subscription', authenticate, vendorController.updateSubscription);
router.post('/:id/payment-link', authenticate, vendorController.createSubscriptionPaymentLink);
router.get('/:id/payment-links', authenticate, vendorController.getPaymentLinks);
router.get('/:id/payment-links/:linkId/invoice', authenticate, vendorController.downloadInvoice);
router.get('/:id/onboarding-email', authenticate, vendorController.generateOnboardingEmailPreview);

router.get('/:id/credit-history', authenticate, requireRole('admin', 'category_manager', 'buyer', 'vendor'), vendorController.getCreditHistory);
router.post('/:id/add-quote-credits', authenticate, vendorController.addQuoteCredits);
router.post('/:id/request-credit-approval', authenticate, vendorController.requestCreditApproval);
router.get('/:id/communications', authenticate, vendorController.getVendorCommunications);
router.post('/:id/communications', authenticate, vendorController.recordVendorCommunication);
router.get('/:id/payment-history', authenticate, vendorController.getVendorPaymentHistory);
router.get('/:id/buyer-uploads', authenticate, vendorController.getSellerBuyerUploads);
router.get('/:id/active-rfqs', authenticate, vendorController.getSellerActiveRFQs);

// Seller Dossier Documents
router.get('/:id/documents', authenticate, accountDocumentController.getSellerDocuments);
router.post('/:id/documents', authenticate, accountDocumentController.uploadSellerDocument);
router.delete('/:id/documents/:docId', authenticate, accountDocumentController.deleteSellerDocument);

module.exports = router;
