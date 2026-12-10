const request = require('supertest');
const app = require('../src/app');
const { authHeader } = require('./testHelpers');
const { SUPPORT_CHAT_MESSAGES, SUPPORT_CHAT_STATUS } = require('../src/config/constants');
const storeService = require('../src/services/storeService');
const supportChatController = require('../src/controllers/supportChatController');

// No assistant grounded in this application's data is connected. Every message must get an
// explicit not_configured result: no canned reply, no escalation and no support ticket.
describe('Support Chat & AI Assistant API', () => {
  jest.setTimeout(30000);

  test('POST /api/support-chat answers greetings and subscription plan queries', async () => {
    const helloRes = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({
      prompt: 'hello',
      userRole: 'buyer',
    });
    expect(helloRes.statusCode).toBe(200);
    expect(helloRes.body).toMatchObject({
      success: true,
      status: SUPPORT_CHAT_STATUS.ANSWERED,
      isEscalated: false,
      ticketId: null,
    });
    expect(helloRes.body.reply).toContain('Procucev');

    const res = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({
      prompt: 'Tell me about subscription plans',
      userRole: 'buyer',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      status: SUPPORT_CHAT_STATUS.ANSWERED,
      isEscalated: false,
      ticketId: null,
    });
    expect(res.body.reply).toContain('Freemium (FREE)');
    expect(res.body.reply).toContain('Silver Plan (Starting from ₹4,999 per user/month)');
    expect(res.body.reply).toContain('Gold Plan (Starting from ₹7,499 per user/month)');
    expect(res.body.reply).toContain('Diamond Plan (Starting from ₹9,999 per user/month)');
    expect(res.body.reply).toContain('https://qua.procucev.com/buyer/subscription-center');
  });

  test('POST /api/support-chat does not fake an escalation when the user asks for an agent', async () => {
    const res = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({
      prompt: 'I am not satisfied with this response, connect with agent',
      userRole: 'buyer',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isEscalated).toBe(false);
    expect(res.body.ticketId).toBeNull();
    expect(res.body.reply).toContain('support@procucev.com');
    expect(res.body.reply).toContain('registered email ID, Contact No., organization name, and RFQ ID');
    expect(JSON.stringify(res.body)).not.toContain('Senior Sourcing Specialist');
  });

  test('POST /api/support-chat returns 400 when prompt is missing', async () => {
    const res = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({});
    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
  });

  test('forwards an unexpected service failure to the error handler instead of replying', () => {
    const failure = new Error('assistant lookup failed');
    const spy = jest.spyOn(storeService, 'handleSupportChat').mockImplementation(() => {
      throw failure;
    });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    try {
      supportChatController.sendMessage({ body: { prompt: 'hello' } }, res, next);
    } finally {
      spy.mockRestore();
    }

    expect(next).toHaveBeenCalledWith(failure);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('POST /api/support-chat returns accurate answers for Mode 1, Mode 2, and Mode 3 queries', async () => {
    const res = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({
      prompt: 'What are Sourcing Modes?',
      userRole: 'buyer',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      status: SUPPORT_CHAT_STATUS.ANSWERED,
      isEscalated: false,
      ticketId: null,
    });
    expect(res.body.reply).toContain('Procucev offers four Sourcing Modes (Mode 0, 1, 2 and 3)');
    expect(res.body.reply).toContain('Mode 0 – Procucev Network Vendors (Freemium)');
    expect(res.body.reply).toContain('Mode 1 – Buyer Added Vendor Management (Silver Plan)');
    expect(res.body.reply).toContain('Mode 2 – Buyer Added Vendor Management + Procucev Vendor Discovery (Gold Plan)');
    expect(res.body.reply).toContain('Mode 3 – Autonomous AI + 360° Qualification (Diamond Plan)');

    const mode2Res = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({
      prompt: 'Tell me about Mode 2',
      userRole: 'buyer',
    });
    expect(mode2Res.statusCode).toBe(200);
    expect(mode2Res.body.reply).toContain('Mode 2 – Buyer Added Vendor Management + Procucev Vendor Discovery (Gold Plan)');
    expect(mode2Res.body.reply).not.toContain('Mode 3 – Autonomous AI + 360° Qualification (Diamond Plan)');

    const mode0Res = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({
      prompt: 'Explain sourcing modes including mode 0',
      userRole: 'buyer',
    });
    expect(mode0Res.statusCode).toBe(200);
    expect(mode0Res.body.reply).toContain('Mode 0 – Procucev Network Vendors (Freemium)');
    expect(mode0Res.body.reply).toContain('Mode 1 – Buyer Added Vendor Management (Silver Plan)');
  });

  test('POST /api/support-chat covers vendor greetings, vendor plans, RFQ creation, downloads, quotes, and directory topics', async () => {
    const cases = [
      { prompt: 'hello', userRole: 'vendor', expected: 'Vendor Support' },
      { prompt: 'What are Vendor Subscription Plans?', userRole: 'vendor', expected: 'https://qua.procucev.com/vendor/vendor-subscription' },
      { prompt: 'What are Vendor Subscription Plans?', userRole: 'vendor', expected: '100 RFQ downloads for 90 days + Catalogue Creation' },
      { prompt: 'How do I create and send an RFQ?', userRole: 'buyer', expected: '24 working hours through SMS, AI Calls, WhatsApp notifications and reminder emails' },
      { prompt: 'How do I download RFQs and submit quotes?', userRole: 'vendor', expected: '**Dashboard / Bid Quotes** section' },
      { prompt: 'How can I contact a support agent?', userRole: 'vendor', expected: 'registered email, Contact number, organization name, and RFQ ID' },
      { prompt: 'How do I view supplier quotes in quote matrix?', userRole: 'buyer', expected: 'Quote Matrix' },
      { prompt: 'How does vendor directory and evaluation work?', userRole: 'buyer', expected: 'Evaluation Summary' },
    ];
    for (const c of cases) {
      const res = await request(app).post('/api/support-chat').set(authHeader(c.userRole)).send({
        prompt: c.prompt,
        userRole: c.userRole,
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.reply).toContain(c.expected);
    }
  });

  test('POST /api/support-chat does not expose buyer sourcing modes or buyer workflows to vendor role', async () => {
    for (const prompt of [
      'What is the difference between Mode 1, 2, and 3?',
      'Explain buyer subscription plans and credits',
      'How do I create and send an RFQ?',
      'How does vendor directory and evaluation work?',
      'How can I contact a support agent?',
    ]) {
      const res = await request(app).post('/api/support-chat').set(authHeader('vendor')).send({
        prompt,
        userRole: 'vendor',
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.reply).not.toContain('Mode 1 – Buyer Added Vendor Management');
      expect(res.body.reply).not.toContain('buyer plans with different procurement features');
      expect(res.body.reply).not.toContain('Buyer Vendor & PO Management');
      expect(res.body.reply).not.toContain('AI RFQ Create');
    }

    const buyerFallback = await request(app).post('/api/support-chat').set(authHeader('buyer')).send({
      prompt: 'Something completely unrelated to procurement',
      userRole: 'buyer',
    });
    expect(buyerFallback.statusCode).toBe(200);
    expect(buyerFallback.body.reply).toContain('Sourcing Modes');
  });

  test('POST /api/support-chat requires authentication', async () => {
    const res = await request(app).post('/api/support-chat').send({ prompt: 'hi' });
    expect(res.statusCode).toBe(401);
  });
});
