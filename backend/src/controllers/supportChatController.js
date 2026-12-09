const storeService = require('../services/storeService');
const { logger } = require('../services/loggerService');
const {
  SUPPORT_CHAT_MESSAGES,
  SUPPORT_CHAT_STATUS,
} = require('../config/constants');

function handleVendorSupportChat(prompt) {
  const normalized = String(prompt || '').trim().toLowerCase();
  const timestamp = new Date().toISOString();
  const answered = (reply) => ({
    success: true,
    status: SUPPORT_CHAT_STATUS.ANSWERED,
    reply,
    isEscalated: false,
    ticketId: null,
    timestamp,
  });

  if (/^(hi|hello|hey|hii+|namaste|good\s+(morning|afternoon|evening)|how\s+are\s+you|thanks?|thank\s+you|help|what\s+can\s+you\s+do)\b/.test(normalized)) {
    return answered(
      'Hello! Welcome to Procucev Vendor Support. I can help you with:\n' +
      '• Downloading RFQs and submitting quotes\n' +
      '• Vendor subscription plans (Freemium / Connect / Select) & RFQ quotas\n' +
      '• Contacting our support team'
    );
  }

  if (/\b(agent|human|executive|helpdesk|support|contact|email|call)\b/.test(normalized)) {
    return answered(
      '**Agent Support**\n' +
      'You can reach our Procucev support team directly at support@procucev.com. Please include your registered email, Contact number, organization name, and RFQ ID (if applicable) so our team can assist you quickly.'
    );
  }

  if (/\b(subscription|subscriptions|plan|plans|pricing|credit|credits|quota|quotas|free\s*trial|freemium|select|upgrade)\b|\bconnect\s+plan\b/.test(normalized)) {
    return answered(
      '**Vendor Subscription Plans**\n' +
      'Procucev offers three vendor subscription plans with different RFQ access and quotation capabilities.\n\n' +
      '• **Freemium:** Unlimited quotation submissions for buyers who have added you to their Preferred Vendor List, plus 5 RFQ downloads for Public Enquiries.\n' +
      '• **Connect Plan:** 50 RFQ downloads for 90 days.\n' +
      '• **Select Plan:** 100 RFQ downloads for 90 days + Catalogue Creation.\n\n' +
      'For more details, visit https://qua.procucev.com/vendor/vendor-subscription'
    );
  }

  if (/\b(download|quote|quotes|quotation|bid|bidding|opportunity|enquiry|enquiries)\b/.test(normalized)) {
    return answered(
      '**How to Download RFQs and Submit Quotes**\n' +
      '1. Go to the **Dashboard / Bid Quotes** section in the sidebar to view all enquiries, including Public Enquiries and My Buyer Enquiries (RFQs from buyers who have added you to their vendor list).\n' +
      '2. Click the **Eye icon** to view the enquiry details. You will be redirected to the details page.\n' +
      '3. Click **Download RFQ / BOQ** (uses 1 download from your plan quota or free credits) to proceed with quotation submission.\n' +
      '4. Submit your quotation with line-item pricing and terms through the **Quotation pop up** (accessible on clicking Submit quote Button) or the 1-click bid link sent via email, WhatsApp, or SMS.'
    );
  }

  return answered(
    'I can help with downloading RFQs and submitting quotes, vendor subscription plans (Freemium, Connect, Select) & RFQ quotas, or connecting you with support (support@procucev.com). Try asking about one of those topics!'
  );
}

function sendMessage(req, res, next) {
  try {
    const { prompt, userRole } = req.body;
    if (!prompt) {
      logger.warn('Failed support chat message: Missing prompt', { body: req.body }, 'SUPPORT_CHAT_CONTROLLER');
      return res.status(400).json({ success: false, error: SUPPORT_CHAT_MESSAGES.PROMPT_REQUIRED });
    }
    const effectiveRole = String(req.user?.role || userRole || 'buyer').toLowerCase().trim();
    logger.info(`Handling support chat query from ${effectiveRole}`, { prompt, userRole: effectiveRole }, 'SUPPORT_CHAT_CONTROLLER');
    const response = effectiveRole === 'vendor'
      ? handleVendorSupportChat(prompt)
      : storeService.handleSupportChat(prompt, userRole);
    if (response && response.success) {
      return res.status(200).json(response);
    }
    // No assistant is connected for other topics, so the message was not answered.
    logger.warn('Support chat is not connected; the message was not answered', { status: response.status }, 'SUPPORT_CHAT_CONTROLLER');
    res.status(503).json({ ...response });
  } catch (err) {
    logger.error('Error handling support chat message', err, 'SUPPORT_CHAT_CONTROLLER');
    next(err);
  }
}

module.exports = {
  sendMessage,
};
