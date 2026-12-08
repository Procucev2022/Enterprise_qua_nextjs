const storeService = require('../services/storeService');
const { logger } = require('../services/loggerService');
const {
  SUPPORT_CHAT_MESSAGES,
  SUPPORT_CHAT_STATUS,
  VENDOR_FREE_CREDITS_LIMIT,
  VENDOR_PLAN_RFQ_QUOTA,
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
      '• Vendor subscription plans (Connect / Select) & RFQ quotas\n' +
      '• Contacting our support team'
    );
  }

  if (/\b(agent|human|executive|helpdesk|support|contact|email|call)\b/.test(normalized)) {
    return answered(
      'You can reach our Procucev support team directly at info@procucev.com. Please include your registered email, organization name, and RFQ number (if applicable) so our team can assist you quickly.'
    );
  }

  if (/\b(subscription|plan|plans|pricing|credit|credits|quota|quotas|free\s*trial|select|upgrade)\b|\bconnect\s+plan\b/.test(normalized)) {
    return answered(
      `Vendor Subscription Plans & RFQ Quotas:\n` +
      `• Free Trial: Includes ${VENDOR_FREE_CREDITS_LIMIT} free quotation credits.\n` +
      `• Connect Plan: ${VENDOR_PLAN_RFQ_QUOTA.connect} RFQ downloads per 3-month period.\n` +
      `• Select Plan: ${VENDOR_PLAN_RFQ_QUOTA.select} RFQ downloads per 3-month period.\n` +
      `You can manage your plan from Vendor Subscription in the sidebar.`
    );
  }

  if (/\b(download|quote|quotes|quotation|bid|bidding|opportunity)\b/.test(normalized)) {
    return answered(
      'How vendors download RFQs and submit quotes:\n' +
      '1. Open Opportunity Feed from the Vendor Portal to see matched RFQs.\n' +
      '2. Click Download RFQ / BOQ (uses 1 download from your plan quota or free credits).\n' +
      '3. Submit line-item pricing and terms via the Quotation Form or the 1-click bid link sent by email/WhatsApp/SMS.'
    );
  }

  return answered(
    'I can help with downloading RFQs and submitting quotes, vendor subscription plans (Connect / Select) & RFQ quotas, or connecting you with support (info@procucev.com). Try asking about one of those topics!'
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
