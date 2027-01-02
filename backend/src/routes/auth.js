const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { authenticate, requireRole } = require('../middleware/auth');
const { createEndpointRateLimiter } = require('../middleware/rateLimiter');

const authRateLimiter = createEndpointRateLimiter({ maxRequests: 30, devMaxRequests: 600, message: 'Too many authentication attempts. Please wait a minute and try again.' });
const otpRateLimiter = createEndpointRateLimiter({ maxRequests: 15, devMaxRequests: 300, message: 'Too many OTP requests. Please wait a minute and try again.' });

// Authentication routes
router.post('/login', authRateLimiter, authController.login);
router.post('/request-otp', otpRateLimiter, authController.requestOtp);
router.post('/verify-otp', authRateLimiter, authController.verifyOtp);
router.post('/register', authRateLimiter, authController.register);
router.post('/vendor-directory/request-otp', otpRateLimiter, authController.requestVendorDirectoryOtp);
router.post('/vendor-directory/verify-otp', authRateLimiter, authController.verifyVendorDirectoryOtp);
router.get('/session', authController.getSession);
router.get('/me', authController.getSession);
router.post('/logout', authController.logout);
// Account holder changing their own password. The account is taken from the
// session, so this can only ever act on the caller's own credential.
router.post('/change-password', authenticate, authController.changePassword);
// Mandatory first-login profile completion for automatically registered buyers
router.post('/complete-buyer-onboarding', authenticate, authController.completeBuyerOnboarding);
// Enumerates every account (id/email/name/role/org/mobile) — Admin-only
router.get('/users', authenticate, requireRole('admin'), authController.listUsers);

module.exports = router;
