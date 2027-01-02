const express = require('express');
const router = express.Router();
const zohoWebhookController = require('../controllers/zohoWebhookController');
const { createEndpointRateLimiter } = require('../middleware/rateLimiter');

const webhookRateLimiter = createEndpointRateLimiter({ maxRequests: 120, devMaxRequests: 600, message: 'Too many webhook requests.' });

router.post('/webhook', webhookRateLimiter, zohoWebhookController.handleWebhook);

module.exports = router;
