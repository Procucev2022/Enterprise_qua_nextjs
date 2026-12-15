'use strict';

const fs = require('fs');
const path = require('path');

describe('Worker 1-minute cron & RFQ list endpoint caps', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('worker.mjs * * * * * cron invokes pollBothInboxesOnce without passing ensureHydrated / hydrateFromDB', () => {
    const workerSrc = fs.readFileSync(path.resolve(__dirname, '../src/worker.mjs'), 'utf8');
    expect(workerSrc).toContain('emailGatewayService.pollBothInboxesOnce()');
    expect(workerSrc).not.toContain('pollBothInboxesOnce(undefined, undefined, { ensureHydrated');
  });

  test('getRFQs enforces default limit=50, max limit=100, and strips heavy raw/attachment content fields', async () => {
    const rfqController = require('../src/controllers/rfqController');
    const storeService = require('../src/services/storeService');

    const syncSpy = jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue([]);
    jest.spyOn(storeService, 'getRFQs').mockReturnValue([
      {
        id: 'rfq-cap-1',
        rfqNumber: 'RFQ261012000001',
        title: 'Cap Test',
        status: 'Quotes Pending',
        buyerAccountId: 'buyer-1',
        createdAt: '2026-12-10T05:00:00Z',
        raw: '{"huge":"blob"}',
        extractedText: 'very large extracted text',
        documentText: 'very large document text',
        rawBodyText: 'raw body',
        bodyHtml: '<p>html</p>',
        attachments: [{ fileName: 'spec.pdf', content: 'base64-huge', dataUrl: 'data:...' }],
        quotes: [
          {
            id: 'q-1',
            unitPrice: 100,
            raw: '{"quote":"blob"}',
            extractedText: 'quote ext',
            attachments: [{ fileName: 'q.pdf', base64: 'base64-huge' }],
          },
        ],
      },
    ]);

    const res = {
      setHeader: jest.fn(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await rfqController.getRFQs(
      { query: { limit: '500' }, user: { id: 'u-1', role: 'admin' } },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(syncSpy).toHaveBeenCalledWith(true, null, 100);
    const payload = res.json.mock.calls[0][0];
    expect(payload.success).toBe(true);
    const item = payload.data[0];
    expect(item.raw).toBeUndefined();
    expect(item.extractedText).toBeUndefined();
    expect(item.documentText).toBeUndefined();
    expect(item.rawBodyText).toBeUndefined();
    expect(item.bodyHtml).toBeUndefined();
    expect(item.attachments[0]).toEqual({ fileName: 'spec.pdf' });
    expect(item.quotes[0].raw).toBeUndefined();
    expect(item.quotes[0].attachments[0]).toEqual({ fileName: 'q.pdf' });

    syncSpy.mockClear();
    await rfqController.getRFQs(
      { query: {}, user: { id: 'u-1', role: 'admin' } },
      res,
      next
    );
    expect(syncSpy).toHaveBeenCalledWith(true, null, 50);
  });

  test('getAllRFQs enforces default limit=50, max limit=100, and strips heavy fields', async () => {
    const rfqController = require('../src/controllers/rfqController');
    const storeService = require('../src/services/storeService');

    const pageSpy = jest.spyOn(storeService, 'getRFQsPage').mockResolvedValue({
      rows: [
        {
          id: 'rfq-all-1',
          rfqNumber: 'RFQ261012000002',
          title: 'CM List Test',
          status: 'Quotes Pending',
          raw: '{"huge":"blob"}',
          extractedText: 'huge text',
          attachments: [{ fileName: 'boq.xlsx', content: 'huge-binary' }],
        },
      ],
      total: 1,
      page: 1,
      limit: 100,
      totalPages: 1,
    });

    const res = { json: jest.fn() };
    const next = jest.fn();

    await rfqController.getAllRFQs(
      { query: { limit: '500', page: '1' }, user: { id: 'cm-1', role: 'category_manager' } },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 100, page: 1 }));
    const payload = res.json.mock.calls[0][0];
    expect(payload.data[0].raw).toBeUndefined();
    expect(payload.data[0].extractedText).toBeUndefined();
    expect(payload.data[0].attachments[0]).toEqual({ fileName: 'boq.xlsx' });

    pageSpy.mockClear();
    await rfqController.getAllRFQs(
      { query: {}, user: { id: 'cm-1', role: 'category_manager' } },
      res,
      next
    );
    expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, page: 1 }));
  });
});
