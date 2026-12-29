import {
  extractLineItemsFromDocument,
  stageDocumentForExtraction,
  classifyLineItems,
  downloadQuoteAttachment,
  fetchQuoteAttachmentBlob,
  uploadRFQAttachment,
  rfqAttachmentUrl,
  createRFQ,
  fetchRFQById,
  fetchRFQList,
  fetchAllRFQs,
  fetchAllRFQsForExport,
  fetchVendorCandidates,
  fetchAllVendors,
  withVendorFetchSignal,
  inviteVendorsToRFQ,
  updateRFQ,
  deleteRFQ,
  submitRFQInquiry,
  replyToRFQInquiry,
  requestVendorCategoryUpdateEmail,
  extendRFQ,
  fetchVendorRfqCredits,
  downloadAndUnlockRFQ,
  fetchBuyerDashboardVendorSummary,
  getCachedBuyerDashboardVendorSummary,
  fetchBuyerRfqSummary,
  clearBuyerVendorSummaryCache,
  clearBuyerRfqSummaryCache,
} from '@/lib/rfqClient';
import { recordApiMutation } from '@/lib/apiMutationTracker';
import { authClient } from '@/lib/authClient';
import { logger } from '@/lib/logger';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { RFQCreatePayload, RFQItem } from '@/lib/types';

describe('rfqClient.extractLineItemsFromDocument', () => {
  const originalFetch = global.fetch;

  const draft = {
    title: 'Pump Requirement',
    category: 'Engineering Spares - Mechanical',
    targetDeliveryDate: '2026-09-15',
    estimatedBudget: null,
    extractedEntities: [],
    source: 'web_portal' as const,
  };

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('posts the document to the extraction endpoint and returns the draft', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: draft,
        classification: { totalExtracted: 1, accepted: 1, duplicatesRemoved: 0, needsReview: 0, autoClassified: 1 },
        extraction: { model: 'gemini-3.6-flash' },
      }),
    });

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12' });

    expect(res.success).toBe(true);
    expect(res.data?.title).toBe('Pump Requirement');
    expect(res.extraction?.model).toBe('gemini-3.6-flash');

    const [path, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(path).toBe('/api/rfqs/extract');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12' });
  });

  test('attaches the session token when one is held', async () => {
    authClient.setSession(
      { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: draft }),
    });

    await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect((global.fetch as jest.Mock).mock.calls[0][1].headers.Authorization).toBe('Bearer jwt-token');
  });

  test('omits the Authorization header when there is no session', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: draft }),
    });

    await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect((global.fetch as jest.Mock).mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  // Fail closed: an unreachable API must never look like a successful extraction.
  test('reports a network failure rather than fabricating line items', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect(res.success).toBe(false);
    expect(res.reason).toBe('NETWORK');
    expect(res.error).toBe(UI_STRINGS.auth.networkUnreachable);
    expect(res.data).toBeUndefined();
  });

  test('passes the server reason and message straight through on a 422', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ success: false, reason: 'NOT_CONFIGURED', error: 'AI extraction is not configured.' }),
    });

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect(res).toEqual({ success: false, reason: 'NOT_CONFIGURED', error: 'AI extraction is not configured.' });
  });

  test('treats a non-JSON body as an unreadable response', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => {
        throw new Error('not json');
      },
    });

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect(res.success).toBe(false);
    expect(res.reason).toBe('AI_FAILED');
    expect(res.error).toBe(UI_STRINGS.rfqExtraction.unreadableResponse);
  });

  // 422 is what the endpoint returns when it rejects a document, and this covers
  // the case where it omits both `reason` and `error`. A 5xx would instead be a
  // transport failure, which is reported separately and asserted further down.
  test('falls back to a default message when the server sends none', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ success: false }),
    });

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect(res.reason).toBe('AI_FAILED');
    expect(res.error).toBe(UI_STRINGS.rfqExtraction.unreadableResponse);
  });

  // A 200 with success:true but no draft is malformed and must not be trusted.
  test('rejects a success response that carries no draft', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect(res.success).toBe(false);
  });
});

describe('rfqClient.stageDocumentForExtraction', () => {
  const originalFetch = global.fetch;
  const file = new File(['%PDF-1.4 body'], 'spec.pdf', { type: 'application/pdf' });

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('posts the raw file body (not JSON) and returns the staged key', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { key: 'abc-123', size: 13 } }),
    });

    const res = await stageDocumentForExtraction(file, 'application/pdf');

    expect(res).toEqual({ success: true, key: 'abc-123' });
    const [path, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(path).toBe('/api/rfqs/extract/stage?mimeType=application%2Fpdf');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/pdf');
    expect(init.body).toBe(file);
  });

  test('attaches the session token when one is held', async () => {
    authClient.setSession(
      { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { key: 'abc-123' } }),
    });

    await stageDocumentForExtraction(file, 'application/pdf');

    expect((global.fetch as jest.Mock).mock.calls[0][1].headers.Authorization).toBe('Bearer jwt-token');
  });

  test('reports tooLarge on a 413 without attempting to parse the body', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 413 });

    const res = await stageDocumentForExtraction(file, 'application/pdf');

    expect(res).toEqual({
      success: false,
      tooLarge: true,
      error: 'This document is too large to extract from.',
    });
  });

  test('reports a network failure rather than silently dropping the document', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

    const res = await stageDocumentForExtraction(file, 'application/pdf');

    expect(res.success).toBe(false);
    expect(res.error).toBe(UI_STRINGS.auth.networkUnreachable);
  });

  test('treats a non-JSON response as unreadable', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    });

    const res = await stageDocumentForExtraction(file, 'application/pdf');

    expect(res.success).toBe(false);
    expect(res.error).toBe(UI_STRINGS.rfqExtraction.unreadableResponse);
  });

  test('reports failure when the server omits a key', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: {} }),
    });

    const res = await stageDocumentForExtraction(file, 'application/pdf');

    expect(res.success).toBe(false);
  });

  test('surfaces the server error message on failure', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({ success: false, error: 'Object storage is not configured.' }),
    });

    const res = await stageDocumentForExtraction(file, 'application/pdf');

    expect(res).toEqual({ success: false, error: 'Object storage is not configured.' });
  });
});

describe('rfqClient.classifyLineItems', () => {
  const originalFetch = global.fetch;

  const row = {
    id: 'ent-1',
    itemName: 'Flanged Gate Valve 4 inch',
    quantity: 24,
    unit: 'Nos',
    targetDate: '2026-09-18',
    technicalSpecs: 'ASTM A216 WCB',
    confidence: 90,
    category: 'Pumps & Accessories',
    majorCategory: 'Engineering Spares - Mechanical',
    minorCategory: 'Pumps & Accessories',
  };

  const classified = {
    title: 'Valve Requirement',
    category: 'Engineering Spares - Mechanical',
    targetDeliveryDate: '2026-09-18',
    estimatedBudget: null,
    extractedEntities: [{ ...row, minorCategory: 'Hoses, Valves & Fittings' }],
    source: 'web_portal' as const,
  };

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('posts the rows to the ingest endpoint and returns the classified draft', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: classified,
        classification: { totalExtracted: 1, accepted: 1, duplicatesRemoved: 0, needsReview: 0, autoClassified: 1 },
      }),
    });

    const res = await classifyLineItems([row]);

    expect(res.success).toBe(true);
    expect(res.data?.extractedEntities[0].minorCategory).toBe('Hoses, Valves & Fittings');
    expect(res.classification?.accepted).toBe(1);

    const [path, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(path).toBe('/api/rfqs/ingest');
    expect(init.method).toBe('POST');
  });

  // An explicit category wins server-side, so sending the current one would make
  // re-classification a no-op.
  test('withholds the categories already on the rows', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: classified }),
    });

    await classifyLineItems([row]);

    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      lineItems: [
        {
          id: 'ent-1',
          itemName: 'Flanged Gate Valve 4 inch',
          quantity: 24,
          unit: 'Nos',
          targetDate: '2026-09-18',
          technicalSpecs: 'ASTM A216 WCB',
        },
      ],
    });
  });

  test('attaches the session token when one is held', async () => {
    authClient.setSession(
      { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: classified }),
    });

    await classifyLineItems([row]);

    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer jwt-token');
  });

  test('reports the network as unreachable rather than throwing', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

    const res = await classifyLineItems([row]);

    expect(res.success).toBe(false);
    expect(res.error).toBe(UI_STRINGS.auth.networkUnreachable);
  });

  test('reports an unparseable reply as a classification failure', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => {
        throw new Error('not json');
      },
    });

    const res = await classifyLineItems([row]);

    expect(res.success).toBe(false);
    expect(res.error).toBe(UI_STRINGS.rfqExtraction.classifyFailed);
  });

  test('surfaces the server error on a rejected payload', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ success: false, error: 'lineItems must be an array of extracted rows.' }),
    });

    const res = await classifyLineItems([row]);

    expect(res.success).toBe(false);
    expect(res.error).toBe('lineItems must be an array of extracted rows.');
  });

  test('falls back to the generic message when the server sends none', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ success: false }),
    });

    const res = await classifyLineItems([row]);

    expect(res.error).toBe(UI_STRINGS.rfqExtraction.classifyFailed);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Transport failures must not be reported as model failures
//
// When the API is stopped, the Next dev proxy answers with an HTML 500. Reporting
// the generic "unexpected response" for that blamed the AI for an unreachable
// backend, which is what made a plain "backend not started" look like a bug in
// extraction.
// ══════════════════════════════════════════════════════════════════════════════
describe('rfqClient transport failure reporting', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('extractLineItemsFromDocument reports an unreachable API on a 5xx', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      // A proxy error page is HTML, so parsing must never even be attempted.
      json: async () => {
        throw new Error('Unexpected token < in JSON');
      },
    });

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12' });

    expect(res.success).toBe(false);
    expect(res.reason).toBe('NETWORK');
    expect(res.error).toBe(formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 500 }));
  });

  test('extractLineItemsFromDocument names the status it saw', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({}),
    });

    const res = await extractLineItemsFromDocument({ fileName: 'BOQ.xlsx', documentText: 'x' });

    expect(res.error).toContain('502');
  });

  test('classifyLineItems reports an unreachable API on a 5xx', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => {
        throw new Error('Unexpected token < in JSON');
      },
    });

    const res = await classifyLineItems([
      {
        id: 'ent-1',
        itemName: 'Flanged Gate Valve',
        quantity: 2,
        unit: 'Nos',
        targetDate: '2026-09-18',
        technicalSpecs: '',
        confidence: 90,
        category: 'Pumps & Accessories',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Pumps & Accessories',
      },
    ]);

    expect(res.success).toBe(false);
    expect(res.error).toBe(formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 503 }));
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Supporting document attachments
//
// Deliberately separate from extraction: on the manual path the document is
// evidence to keep with the RFQ, so no Gemini quota is spent reading it.
// ══════════════════════════════════════════════════════════════════════════════
describe('rfqClient.uploadRFQAttachment', () => {
  const originalFetch = global.fetch;

  const stored = {
    id: 'a1b2c3d4-0000-4000-8000-abcdefabcdef',
    fileName: 'annexure.pdf',
    mimeType: 'application/pdf',
    size: 27,
    uploadedAt: '2026-09-02T11:07:16.000Z',
  };

  const pdf = () => new File(['%PDF-1.4 body'], 'annexure.pdf', { type: 'application/pdf' });

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('posts the file to the attachment endpoint and returns its metadata', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ success: true, data: stored }),
    });

    const res = await uploadRFQAttachment(pdf());

    expect(res.success).toBe(true);
    expect(res.data).toEqual(stored);

    const [path, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(path).toBe('/api/rfqs/attachments');
    expect(init.method).toBe('POST');

    const sent = JSON.parse(init.body);
    expect(sent.fileName).toBe('annexure.pdf');
    expect(sent.mimeType).toBe('application/pdf');
    // Base64 only, with the data-URL prefix removed.
    expect(sent.content).not.toContain('data:');
    expect(sent.content.length).toBeGreaterThan(0);
  });

  test('infers message/rfc822 for .eml files when browser omits file.type', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        success: true,
        data: { ...stored, fileName: 'smaple rfq email.eml', mimeType: 'message/rfc822' },
      }),
    });

    const emlFile = new File(['From: a@b.com\n\nBody'], 'smaple rfq email.eml', { type: '' });
    const res = await uploadRFQAttachment(emlFile);

    expect(res.success).toBe(true);
    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    const sent = JSON.parse(init.body);
    expect(sent.mimeType).toBe('message/rfc822');
  });

  test('attaches the session token when one is held', async () => {
    authClient.setSession(
      { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ success: true, data: stored }),
    });

    await uploadRFQAttachment(pdf());

    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer jwt-token');
  });

  test('reports the network as unreachable rather than throwing', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

    const res = await uploadRFQAttachment(pdf());

    expect(res.success).toBe(false);
    expect(res.error).toBe(UI_STRINGS.auth.networkUnreachable);
  });

  test('reports an unreachable API on a 5xx', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('html');
      },
    });

    const res = await uploadRFQAttachment(pdf());

    expect(res.success).toBe(false);
    expect(res.error).toBe(formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 502 }));
  });

  test('surfaces the refusal the server gave', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ success: false, reason: 'UNSUPPORTED_TYPE', error: 'That file type cannot be attached.' }),
    });

    const res = await uploadRFQAttachment(pdf());

    expect(res.success).toBe(false);
    expect(res.error).toBe('That file type cannot be attached.');
  });

  test('falls back to a generic message when the server sends none', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ success: false }),
    });

    const res = await uploadRFQAttachment(pdf());

    expect(res.error).toBe(UI_STRINGS.rfqExtraction.attachUnreachable);
  });

  test('reports an unparseable reply', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => {
        throw new Error('not json');
      },
    });

    const res = await uploadRFQAttachment(pdf());

    expect(res.success).toBe(false);
    expect(res.error).toBe(UI_STRINGS.rfqExtraction.attachUnreachable);
  });

  // A file the browser cannot read must not be reported as a server fault.
  test('reports a file that cannot be read', async () => {
    global.fetch = jest.fn();
    jest.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
      this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>);
    });

    const res = await uploadRFQAttachment(pdf());

    expect(res.success).toBe(false);
    expect(res.error).toBe(UI_STRINGS.rfqExtraction.attachUnreachable);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('rfqAttachmentUrl', () => {
  test('addresses a stored document by id', () => {
    expect(rfqAttachmentUrl('a1b2c3d4-0000-4000-8000-abcdefabcdef')).toBe(
      '/api/rfqs/attachments/a1b2c3d4-0000-4000-8000-abcdefabcdef'
    );
  });

  test('encodes an id so it cannot alter the path', () => {
    expect(rfqAttachmentUrl('../secret')).toBe('/api/rfqs/attachments/..%2Fsecret');
  });
});

// ==============================================================================
// PERSISTENCE CALLS
// ==============================================================================
// createRFQ / fetchRFQById / fetchRFQList are the only routes RFQ data travels
// on now, and all three are authenticated and organisation-scoped server-side.
// The cases below pin down what each one reports back, because the caller has to
// distinguish "the server said no" from "the server never answered": the wizard
// keeps the buyer's keyed rows in one case and not the other.
// ==============================================================================

describe('rfqClient RFQ persistence', () => {
  const originalFetch = global.fetch;

  const RFQ: RFQItem = {
    id: '41',
    rfqNumber: 'RFQ260409000512',
    title: 'Mechanical Spares Procurement',
    category: 'Engineering Spares - Mechanical',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 0,
    targetDeliveryDate: '2026-09-30',
    budget: 0,
    createdAt: '2026-09-04T10:00:00.000Z',
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
  };

  const PAYLOAD: RFQCreatePayload = {
    title: 'Mechanical Spares Procurement',
    category: 'Engineering Spares - Mechanical',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    source: 'manual_entry',
    budget: 0,
    targetDeliveryDate: '2026-09-30',
    deliveryLocation: 'Navi Mumbai Plant, Gate 3',
    deliveryPincode: '400701',
    extractedEntities: [],
    attachments: [],
  };

  /** A minimal Response double. `status` is always set: the client reads it. */
  const reply = (status: number, body: unknown) =>
    jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

  const unreadable = (status: number) =>
    jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        throw new Error('not json');
      },
    });

  const signIn = () =>
    authClient.setSession(
      { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
      'jwt-token'
    );

  const lastInit = () => (global.fetch as jest.Mock).mock.calls[0][1];
  const lastPath = () => (global.fetch as jest.Mock).mock.calls[0][0];

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  describe('createRFQ', () => {
    test('posts the payload and returns the record the server saved', async () => {
      global.fetch = reply(201, { success: true, data: RFQ });

      const res = await createRFQ(PAYLOAD);

      expect(res.success).toBe(true);
      // The server's record, not the object that went in: it owns the number.
      expect(res.success && res.rfq).toEqual(RFQ);
      expect(lastPath()).toBe('/api/rfqs');
      expect(lastInit().method).toBe('POST');
      expect(JSON.parse(lastInit().body)).toEqual(PAYLOAD);
    });

    test('attaches the session token when one is held', async () => {
      signIn();
      global.fetch = reply(201, { success: true, data: RFQ });

      await createRFQ(PAYLOAD);

      expect(lastInit().headers.Authorization).toBe('Bearer jwt-token');
      expect(lastInit().headers['Content-Type']).toBe('application/json');
    });

    test('sends no Authorization header when there is no session', async () => {
      global.fetch = reply(201, { success: true, data: RFQ });

      await createRFQ(PAYLOAD);

      expect(lastInit().headers.Authorization).toBeUndefined();
    });

    test('reports an unreachable API rather than claiming the RFQ was saved', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await createRFQ(PAYLOAD);

      expect(res).toEqual({
        success: false,
        reason: 'NETWORK',
        error: UI_STRINGS.auth.networkUnreachable,
      });
    });

    test('names the status when the reply cannot be read', async () => {
      global.fetch = unreadable(502);

      const res = await createRFQ(PAYLOAD);

      expect(res.success).toBe(false);
      expect(res.success === false && res.reason).toBe('NETWORK');
      expect(res.success === false && res.error).toBe(
        formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 502 })
      );
    });

    test('reports an expired session on a 401', async () => {
      global.fetch = reply(401, { success: false, error: 'Token expired.' });

      const res = await createRFQ(PAYLOAD);

      expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Token expired.' });
    });

    test('falls back to the session message when a 403 explains nothing', async () => {
      global.fetch = reply(403, {});

      const res = await createRFQ(PAYLOAD);

      expect(res).toEqual({
        success: false,
        reason: 'UNAUTHORIZED',
        error: UI_STRINGS.auth.sessionExpired,
      });
    });

    // Surfaced per field so the dialog can mark the input that caused it.
    test('passes field errors through on a 400', async () => {
      global.fetch = reply(400, {
        success: false,
        error: 'The RFQ was rejected.',
        fieldErrors: { deliveryPincode: 'PIN Code must be 6 digits.' },
      });

      const res = await createRFQ(PAYLOAD);

      expect(res).toEqual({
        success: false,
        reason: 'VALIDATION',
        error: 'The RFQ was rejected.',
        fieldErrors: { deliveryPincode: 'PIN Code must be 6 digits.' },
      });
    });

    test('reports a server fault on a 500', async () => {
      global.fetch = reply(500, { success: false, error: 'Database unavailable.' });

      const res = await createRFQ(PAYLOAD);

      expect(res.success === false && res.reason).toBe('SERVER');
      expect(res.success === false && res.error).toBe('Database unavailable.');
    });

    test('falls back to a default message when the server sends none', async () => {
      global.fetch = reply(500, {});

      const res = await createRFQ(PAYLOAD);

      expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.loadFailed);
    });

    // A 200 that carries no record is a failure: adopting nothing would leave the
    // dialog reporting success over an RFQ that was never written.
    test('rejects a 200 that carries no record', async () => {
      global.fetch = reply(200, { success: true });

      const res = await createRFQ(PAYLOAD);

      expect(res.success).toBe(false);
      expect(res.success === false && res.reason).toBe('SERVER');
    });

    test('rejects a 200 whose body denies success', async () => {
      global.fetch = reply(200, { success: false, data: RFQ, error: 'Not saved.' });

      const res = await createRFQ(PAYLOAD);

      expect(res.success === false && res.error).toBe('Not saved.');
    });
  });

  describe('fetchRFQById', () => {
    test('reads one RFQ through the scoped endpoint', async () => {
      global.fetch = reply(200, { success: true, data: RFQ });

      const res = await fetchRFQById('RFQ260409000512');

      expect(res.success && res.rfq).toEqual(RFQ);
      expect(lastPath()).toBe('/api/rfqs/RFQ260409000512');
    });

    // An identifier is part of the path, so it cannot be allowed to alter it.
    test('encodes the identifier into the path', async () => {
      global.fetch = reply(200, { success: true, data: RFQ });

      await fetchRFQById('../bootstrap');

      expect(lastPath()).toBe('/api/rfqs/..%2Fbootstrap');
    });

    test('attaches the session token when one is held', async () => {
      signIn();
      global.fetch = reply(200, { success: true, data: RFQ });

      await fetchRFQById('41');

      expect(lastInit().headers).toEqual({ Authorization: 'Bearer jwt-token' });
    });

    test('sends no headers when there is no session', async () => {
      global.fetch = reply(200, { success: true, data: RFQ });

      await fetchRFQById('41');

      expect(lastInit().headers).toEqual({});
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await fetchRFQById('41');

      expect(res).toEqual({
        success: false,
        reason: 'NETWORK',
        error: UI_STRINGS.auth.networkUnreachable,
      });
    });

    test('names the status when the reply cannot be read', async () => {
      global.fetch = unreadable(503);

      const res = await fetchRFQById('41');

      expect(res.success === false && res.error).toBe(
        formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 503 })
      );
    });

    test('reports an expired session on a 403', async () => {
      global.fetch = reply(403, { error: 'No organisation on the session.' });

      const res = await fetchRFQById('41');

      expect(res).toEqual({
        success: false,
        reason: 'UNAUTHORIZED',
        error: 'No organisation on the session.',
      });
    });

    test('falls back to the session message on an unexplained 401', async () => {
      global.fetch = reply(401, {});

      const res = await fetchRFQById('41');

      expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
    });

    // Another organisation's RFQ reports as not found, which is what the backend
    // returns for it: the same answer as a number that never existed.
    test('reports a 404 as not found', async () => {
      global.fetch = reply(404, { success: false, error: 'No such RFQ.' });

      const res = await fetchRFQById('RFQ-OTHER-ORG');

      expect(res).toEqual({ success: false, reason: 'NOT_FOUND', error: 'No such RFQ.' });
    });

    test('falls back to the not-found message when the server sends none', async () => {
      global.fetch = reply(404, {});

      const res = await fetchRFQById('nope');

      expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.notFoundMessage);
    });

    test('reports a server fault on a 500', async () => {
      global.fetch = reply(500, { error: 'Query failed.' });

      const res = await fetchRFQById('41');

      expect(res).toEqual({ success: false, reason: 'SERVER', error: 'Query failed.' });
    });

    test('rejects a 200 that carries no record', async () => {
      global.fetch = reply(200, { success: true });

      const res = await fetchRFQById('41');

      expect(res.success === false && res.reason).toBe('SERVER');
      expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.loadFailed);
    });
  });

  describe('fetchRFQList', () => {
    test('reads the organisation-scoped list', async () => {
      global.fetch = reply(200, { success: true, data: [RFQ] });

      const res = await fetchRFQList();

      expect(res.success && res.rfqs).toEqual([RFQ]);
      expect(lastPath()).toBe('/api/rfqs');
    });

    test('passes options (summary and limit) query params when provided', async () => {
      global.fetch = reply(200, { success: true, data: [RFQ] });

      const res = await fetchRFQList({ summary: true, limit: 25 });

      expect(res.success && res.rfqs).toEqual([RFQ]);
      expect(lastPath()).toBe('/api/rfqs?summary=true&limit=25');
    });

    // An empty list is a valid answer: a buyer who has raised nothing has none.
    test('accepts an empty list', async () => {
      global.fetch = reply(200, { success: true, data: [] });

      const res = await fetchRFQList();

      expect(res).toEqual({ success: true, rfqs: [] });
    });

    test('attaches the session token when one is held', async () => {
      signIn();
      global.fetch = reply(200, { success: true, data: [] });

      await fetchRFQList();

      expect(lastInit().headers).toEqual({ Authorization: 'Bearer jwt-token' });
    });

    test('sends no headers when there is no session', async () => {
      global.fetch = reply(200, { success: true, data: [] });

      await fetchRFQList();

      expect(lastInit().headers).toEqual({});
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await fetchRFQList();

      expect(res).toEqual({
        success: false,
        reason: 'NETWORK',
        error: UI_STRINGS.auth.networkUnreachable,
      });
    });

    test('names the status when the reply cannot be read', async () => {
      global.fetch = unreadable(500);

      const res = await fetchRFQList();

      expect(res.success === false && res.error).toBe(
        formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 500 })
      );
    });

    test('reports an expired session on a 401', async () => {
      global.fetch = reply(401, { error: 'Missing token.' });

      const res = await fetchRFQList();

      expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Missing token.' });
    });

    test('falls back to the session message on an unexplained 403', async () => {
      global.fetch = reply(403, {});

      const res = await fetchRFQList();

      expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
    });

    test('reports a server fault on a 500', async () => {
      global.fetch = reply(500, { error: 'Query failed.' });

      const res = await fetchRFQList();

      expect(res).toEqual({ success: false, reason: 'SERVER', error: 'Query failed.' });
    });

    // Anything other than an array would be spread onto the dashboard as though
    // it were RFQs, so the shape is checked rather than trusted.
    test('rejects a body whose data is not an array', async () => {
      global.fetch = reply(200, { success: true, data: { rfqNumber: 'RFQ-1' } });

      const res = await fetchRFQList();

      expect(res.success === false && res.reason).toBe('SERVER');
      expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.loadFailed);
    });

    test('rejects a 200 whose body denies success', async () => {
      global.fetch = reply(200, { success: false, data: [], error: 'Not available.' });

      const res = await fetchRFQList();

      expect(res.success === false && res.error).toBe('Not available.');
    });
  });

  describe('fetchAllRFQs', () => {
    test('reads the cross-buyer oversight list', async () => {
      global.fetch = reply(200, { success: true, data: [RFQ] });

      const res = await fetchAllRFQs();

      expect(res.success && res.rfqs).toEqual([RFQ]);
      expect(lastPath()).toBe('/api/rfqs/all');
    });

    test('accepts summary and limit options', async () => {
      global.fetch = reply(200, { success: true, data: [RFQ] });

      await fetchAllRFQs({ summary: true, limit: 10 });
      expect(lastPath()).toBe('/api/rfqs/all?summary=true&limit=10');
    });

    test('attaches the session token when one is held', async () => {
      signIn();
      global.fetch = reply(200, { success: true, data: [] });

      await fetchAllRFQs();

      expect(lastInit().headers).toEqual({ Authorization: 'Bearer jwt-token' });
    });

    test('sends no headers when there is no session', async () => {
      global.fetch = reply(200, { success: true, data: [] });

      await fetchAllRFQs();

      expect(lastInit().headers).toEqual({});
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await fetchAllRFQs();

      expect(res).toEqual({ success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable });
    });

    test('names the status when the reply cannot be read', async () => {
      global.fetch = unreadable(500);

      const res = await fetchAllRFQs();

      expect(res.success === false && res.error).toBe(
        formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 500 })
      );
    });

    test('reports UNAUTHORIZED when a buyer or vendor token is rejected with 403', async () => {
      global.fetch = reply(403, { error: 'Forbidden.' });

      const res = await fetchAllRFQs();

      expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Forbidden.' });
    });

    test('falls back to the session message on an unexplained 401', async () => {
      global.fetch = reply(401, {});

      const res = await fetchAllRFQs();

      expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
    });

    test('reports a server fault on a 500', async () => {
      global.fetch = reply(500, { error: 'Query failed.' });

      const res = await fetchAllRFQs();

      expect(res).toEqual({ success: false, reason: 'SERVER', error: 'Query failed.' });
    });

    test('rejects a body whose data is not an array', async () => {
      global.fetch = reply(200, { success: true, data: null });

      const res = await fetchAllRFQs();

      expect(res.success === false && res.reason).toBe('SERVER');
      expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.loadFailed);
    });

    test('passes page, search, status, buyer, startDate and endDate query options', async () => {
      global.fetch = reply(200, {
        success: true,
        rfqs: [RFQ],
        total: 250,
        page: 2,
        limit: 100,
        totalPages: 3,
      });

      const res = await fetchAllRFQs({
        page: 2,
        limit: 100,
        search: '  pump  ',
        status: 'Quotes Pending',
        buyer: 'Acme Buyer',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
      });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.rfqs).toEqual([RFQ]);
        expect(res.total).toBe(250);
        expect(res.page).toBe(2);
        expect(res.limit).toBe(100);
        expect(res.totalPages).toBe(3);
      }
      expect(lastPath()).toBe(
        '/api/rfqs/all?limit=100&page=2&search=pump&status=Quotes+Pending&buyer=Acme+Buyer&startDate=2026-01-01&endDate=2026-12-31'
      );
    });

    test('ignores "all" status and buyer, and empty strings in options', async () => {
      global.fetch = reply(200, {
        success: true,
        data: [RFQ],
      });

      const res = await fetchAllRFQs({
        search: '   ',
        status: 'all',
        buyer: 'all',
      });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.total).toBe(1);
        expect(res.page).toBe(1);
        expect(res.limit).toBe(100);
        expect(res.totalPages).toBe(1);
      }
      expect(lastPath()).toBe('/api/rfqs/all');
    });

    test('resets session on 401 response', async () => {
      const clearSpy = jest.spyOn(authClient, 'setSession');
      global.fetch = reply(401, { error: 'Token invalid' });

      const res = await fetchAllRFQs();

      expect(res).toEqual({
        success: false,
        reason: 'UNAUTHORIZED',
        error: 'Token invalid',
      });
      expect(clearSpy).toHaveBeenCalledWith(null, null);
      clearSpy.mockRestore();
    });

    test('sends skipCount=true and omits fabricated total/totalPages when server omits them', async () => {
      global.fetch = reply(200, { success: true, data: [RFQ], page: 2, limit: 100 });

      const res = await fetchAllRFQs({ summary: true, limit: 100, page: 2, skipCount: true });

      expect(lastPath()).toBe('/api/rfqs/all?summary=true&limit=100&page=2&skipCount=true');
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.total).toBeUndefined();
        expect(res.totalPages).toBeUndefined();
        expect(res.page).toBe(2);
      }
    });
  });

  describe('fetchAllRFQsForExport', () => {
    test('fetches all matching pages sequentially with skipCount=true and deduplicates rows', async () => {
      const page1 = Array.from({ length: 2 }, (_, i) => ({ ...RFQ, id: `p1-${i}`, rfqNumber: `RFQ-P1-${i}` }));
      const page2 = [
        { ...RFQ, id: 'p1-1', rfqNumber: 'RFQ-P1-1' }, // overlapping row from live write
        { ...RFQ, id: 'p2-0', rfqNumber: 'RFQ-P2-0' },
      ];
      const page3 = [{ ...RFQ, id: '', rfqNumber: '' }];
      const fetchMock = jest.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: page1, page: 1, limit: 2 }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: page2, page: 2, limit: 2 }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: page3, page: 3, limit: 2 }) });
      global.fetch = fetchMock;
      const progress = jest.fn();

      const res = await fetchAllRFQsForExport({
        search: 'cable',
        status: 'Quotes Pending',
        buyer: 'Alpha Buyer',
        startDate: '2026-11-01',
        endDate: '2026-12-28',
        pageSize: 2,
        onProgress: progress,
      });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.rfqs).toHaveLength(4);
        expect(res.rfqs.map((r) => r.id)).toEqual(['p1-0', 'p1-1', 'p2-0', '']);
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(String(fetchMock.mock.calls[0][0])).toContain('summary=true&limit=2&page=1&search=cable&status=Quotes+Pending&buyer=Alpha+Buyer&startDate=2026-11-01&endDate=2026-12-28&skipCount=true');
      expect(String(fetchMock.mock.calls[1][0])).toContain('page=2');
      expect(String(fetchMock.mock.calls[2][0])).toContain('page=3');
      expect(progress).toHaveBeenNthCalledWith(1, 2);
      expect(progress).toHaveBeenNthCalledWith(2, 3);
      expect(progress).toHaveBeenNthCalledWith(3, 4);
    });

    test('stops cleanly when totalPages is reached or repeated page adds no new rows', async () => {
      const fetchTotal = jest.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: [{ ...RFQ, id: 't1' }, { ...RFQ, id: 't2' }], page: 1, limit: 2, total: 4, totalPages: 2 }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: [{ ...RFQ, id: 't3' }, { ...RFQ, id: 't4' }], page: 2, limit: 2, total: 4, totalPages: 2 }) });
      global.fetch = fetchTotal;

      const totalRes = await fetchAllRFQsForExport({ pageSize: 2 });
      expect(totalRes.success && totalRes.rfqs.length).toBe(4);
      expect(fetchTotal).toHaveBeenCalledTimes(2);

      const fetchDup = jest.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: [{ ...RFQ, id: 'd1' }, { ...RFQ, id: 'd2' }] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: [{ ...RFQ, id: 'd1' }, { ...RFQ, id: 'd2' }] }) });
      global.fetch = fetchDup;

      const dupRes = await fetchAllRFQsForExport({ pageSize: 2 });
      expect(dupRes.success && dupRes.rfqs.length).toBe(2);
      expect(fetchDup).toHaveBeenCalledTimes(2);
    });

    test('fails without partial export on request failure, abort, or maxPages exceeded', async () => {
      global.fetch = jest.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: [{ ...RFQ, id: 'x1' }, { ...RFQ, id: 'x2' }] }) })
        .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ success: false, error: 'Server busy' }) });

      const errRes = await fetchAllRFQsForExport({ pageSize: 2 });
      expect(errRes).toEqual({ success: false, reason: 'SERVER', error: 'Server busy' });

      const controller = new AbortController();
      controller.abort();
      const abortRes = await fetchAllRFQsForExport({ signal: controller.signal });
      expect(abortRes).toEqual({ success: false, reason: 'NETWORK', error: UI_STRINGS.allRfqs.exportFailed });

      global.fetch = jest.fn().mockImplementation(async (url: string) => {
        const match = /page=(\d+)/.exec(String(url));
        const p = match ? Number(match[1]) : 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: [{ ...RFQ, id: `m-${p}-a` }, { ...RFQ, id: `m-${p}-b` }] }),
        };
      });
      const limitRes = await fetchAllRFQsForExport({ pageSize: 2, maxPages: 2 });
      expect(limitRes).toEqual({ success: false, reason: 'SERVER', error: UI_STRINGS.allRfqs.exportLimitExceeded });

      // Default args (no options object)
      global.fetch = reply(200, { success: true, data: [{ ...RFQ, id: '', rfqNumber: 'RFQ-NUM-ONLY' }] });
      const defaultRes = await fetchAllRFQsForExport();
      expect(defaultRes.success && defaultRes.rfqs).toHaveLength(1);
    });
  });

  describe('fetchVendorCandidates', () => {
    test('reads the category-matched candidate pool for an RFQ', async () => {
      global.fetch = reply(200, { success: true, data: [{ id: 'v-1', alreadyInvited: false }] });

      const res = await fetchVendorCandidates('rfq-1');

      expect(res).toEqual({ success: true, candidates: [{ id: 'v-1', alreadyInvited: false }] });
      expect(lastPath()).toBe('/api/rfqs/rfq-1/vendor-candidates');
    });

    test('passes limit parameter when provided', async () => {
      global.fetch = reply(200, { success: true, data: [] });

      await fetchVendorCandidates('rfq-1', 25);

      expect(lastPath()).toBe('/api/rfqs/rfq-1/vendor-candidates?limit=25');
    });

    test('attaches the session token when one is held', async () => {
      signIn();
      global.fetch = reply(200, { success: true, data: [] });

      await fetchVendorCandidates('rfq-1');

      expect(lastInit().headers).toEqual({ Authorization: 'Bearer jwt-token' });
    });

    test('sends no headers when there is no session', async () => {
      global.fetch = reply(200, { success: true, data: [] });

      await fetchVendorCandidates('rfq-1');

      expect(lastInit().headers).toEqual({});
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await fetchVendorCandidates('rfq-1');

      expect(res).toEqual({ success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable });
    });

    test('names the status when the reply cannot be read', async () => {
      global.fetch = unreadable(500);

      const res = await fetchVendorCandidates('rfq-1');

      expect(res.success === false && res.error).toBe(
        formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 500 })
      );
    });

    test('reports UNAUTHORIZED for a buyer/vendor token rejected with 403', async () => {
      global.fetch = reply(403, { error: 'Forbidden.' });

      const res = await fetchVendorCandidates('rfq-1');

      expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Forbidden.' });
    });

    test('falls back to the session message on an unexplained 401', async () => {
      global.fetch = reply(401, {});

      const res = await fetchVendorCandidates('rfq-1');

      expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
    });

    test('reports a server fault on a 500', async () => {
      global.fetch = reply(500, { error: 'Query failed.' });

      const res = await fetchVendorCandidates('rfq-1');

      expect(res).toEqual({ success: false, reason: 'SERVER', error: 'Query failed.' });
    });

    test('rejects a body whose data is not an array', async () => {
      global.fetch = reply(200, { success: true, data: null });

      const res = await fetchVendorCandidates('rfq-1');

      expect(res.success === false && res.reason).toBe('SERVER');
      expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.loadFailed);
    });

    test('reports a 404 for an unknown RFQ as a server fault', async () => {
      global.fetch = reply(404, { error: 'RFQ not found.' });

      const res = await fetchVendorCandidates('does-not-exist');

      expect(res).toEqual({ success: false, reason: 'SERVER', error: 'RFQ not found.' });
    });
  });

  describe('fetchAllVendors', () => {
    const pagination = { page: 1, pageSize: 50, total: 2, totalPages: 1 };

    test('reads one page of vendors and marks them all not-yet-invited', async () => {
      global.fetch = reply(200, { success: true, data: [{ id: 'v-1' }, { id: 'v-2' }], pagination });

      const res = await fetchAllVendors();

      expect(res).toEqual({
        success: true,
        candidates: [
          { id: 'v-1', alreadyInvited: false },
          { id: 'v-2', alreadyInvited: false },
        ],
        pagination,
      });
      expect(lastPath()).toBe('/api/vendors?buyerId=all&page=1&pageSize=50');
    });

    test('supports 310+ categories and caps oversized filter lists to the 16000-char / 400-entry API limit', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });
      const all310Minors = Array.from({ length: 310 }, (_, i) => `Category ${i + 1}`);
      const manyMajors = Array.from({ length: 420 }, (_, i) => `M${i + 1}`);

      await fetchAllVendors({ publicOnly: true, mode3: true, majors: manyMajors, minors: all310Minors });

      const query = lastPath().split('?')[1] || '';
      const parsed = new URLSearchParams(query);
      expect((parsed.get('minors') || '').split(',').length).toBe(310);
      expect((parsed.get('minors') || '').length).toBeLessThanOrEqual(16000);
      expect((parsed.get('majors') || '').split(',').length).toBe(400);
      expect(parsed.get('mode3')).toBe('true');
    });

    test('includes a non-empty search term in the query string', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });

      await fetchAllVendors({ page: 2, pageSize: 25, search: '  bolt  ' });

      expect(lastPath()).toBe('/api/vendors?buyerId=all&page=2&pageSize=25&search=bolt');
    });

    test.each([
      ['560001', '560001'],
      ['560', '560'],
      ['560 001', '560001'],
      ['56', null],
      ['5600012', null],
      ['56A001', null],
      ['', null],
    ])('pincode %p is sent as %p', async (input, expected) => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });

      await fetchAllVendors({ page: 1, pageSize: 20, category: 'IT', minors: ['Laptop'], pincode: input });

      const url = new URL(lastPath(), 'http://localhost');
      expect(url.searchParams.get('pincode')).toBe(expected);
      expect(url.searchParams.get('category')).toBe('IT');
      expect(url.searchParams.get('minors')).toBe('Laptop');
    });

    test('includes publicOnly, deduplicated majors, minors, and valid preferredPincode in the query string when provided', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });

      await fetchAllVendors({
        page: 1,
        pageSize: 100,
        publicOnly: true,
        majors: [' IT ', 'IT', 'Civil Works', ''],
        minors: [' Laptop ', 'Laptop', '  '],
        preferredPincode: '110 002',
      });

      const url = new URL(lastPath(), 'http://localhost');
      expect(url.pathname).toBe('/api/vendors');
      expect(url.searchParams.get('buyerId')).toBe('all');
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.get('pageSize')).toBe('100');
      expect(url.searchParams.get('publicOnly')).toBe('true');
      expect(url.searchParams.get('majors')).toBe('IT,Civil Works');
      expect(url.searchParams.get('minors')).toBe('Laptop');
      expect(url.searchParams.get('preferredPincode')).toBe('110002');
    });

    test('sends en/em dash category names with the plain hyphen the database stores', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });

      await fetchAllVendors({
        page: 1,
        pageSize: 20,
        category: 'Others – New Product',
        majors: ['Others — New Service', 'Others - New Service'],
        minors: ['Stationery'],
        search: 'pen – blue',
      });

      const url = new URL(lastPath(), 'http://localhost');
      expect(url.searchParams.get('category')).toBe('Others - New Product');
      expect(url.searchParams.get('majors')).toBe('Others - New Service');
      expect(url.searchParams.get('minors')).toBe('Stationery');
      // Free-text search is left exactly as typed.
      expect(url.searchParams.get('search')).toBe('pen – blue');
    });

    test('sends en/em dash category names with the plain hyphen the database stores', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });

      await fetchAllVendors({
        page: 1,
        pageSize: 20,
        category: 'Others – New Product',
        majors: ['Others — New Service', 'Others - New Service'],
        minors: ['Stationery'],
        search: 'pen – blue',
      });

      const url = new URL(lastPath(), 'http://localhost');
      expect(url.searchParams.get('category')).toBe('Others - New Product');
      expect(url.searchParams.get('majors')).toBe('Others - New Service');
      expect(url.searchParams.get('minors')).toBe('Stationery');
      // Free-text search is left exactly as typed.
      expect(url.searchParams.get('search')).toBe('pen – blue');
    });

    test('forwards buyerUploadedOnly=true when requested', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });

      await fetchAllVendors({ page: 1, pageSize: 200, buyerUploadedOnly: true });

      const url = new URL(lastPath(), 'http://localhost');
      expect(url.searchParams.get('buyerUploadedOnly')).toBe('true');
      expect(url.searchParams.get('buyerId')).toBe('all');
    });

    test('forwards accountFilter when requested and omits default all', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });

      await fetchAllVendors({ page: 1, pageSize: 50, accountFilter: 'with_login' });
      expect(new URL(lastPath(), 'http://localhost').searchParams.get('accountFilter')).toBe('with_login');

      global.fetch = reply(200, { success: true, data: [], pagination: { ...pagination, total: 0 } });
      await fetchAllVendors({ page: 1, pageSize: 50, accountFilter: 'all' });
      expect(new URL(lastPath(), 'http://localhost').searchParams.get('accountFilter')).toBeNull();
    });

    test('attaches the session token when one is held', async () => {
      signIn();
      global.fetch = reply(200, { success: true, data: [], pagination });

      await fetchAllVendors();

      expect(lastInit().headers).toEqual({ Authorization: 'Bearer jwt-token' });
    });

    test('sends no headers when there is no session', async () => {
      global.fetch = reply(200, { success: true, data: [], pagination });

      await fetchAllVendors();

      expect(lastInit().headers).toEqual({});
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await fetchAllVendors();

      expect(res).toEqual({ success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable });
    });

    test('names the status when the reply cannot be read', async () => {
      global.fetch = unreadable(500);

      const res = await fetchAllVendors();

      expect(res.success === false && res.error).toBe(
        formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 500 })
      );
    });

    test('reports UNAUTHORIZED for a buyer/vendor token rejected with 403', async () => {
      global.fetch = reply(403, { error: 'Forbidden.' });

      const res = await fetchAllVendors();

      expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Forbidden.' });
    });

    test('falls back to the session message on an unexplained 401', async () => {
      global.fetch = reply(401, {});

      const res = await fetchAllVendors();

      expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
    });

    test('reports a server fault on a 500', async () => {
      global.fetch = reply(500, { error: 'Query failed.' });

      const res = await fetchAllVendors();

      expect(res).toEqual({ success: false, reason: 'SERVER', error: 'Query failed.' });
    });

    test('rejects a body whose data is not an array', async () => {
      global.fetch = reply(200, { success: true, data: null, pagination });

      const res = await fetchAllVendors();

      expect(res.success === false && res.reason).toBe('SERVER');
      expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.loadFailed);
    });

    test('rejects a body missing pagination metadata', async () => {
      global.fetch = reply(200, { success: true, data: [{ id: 'v-1' }] });

      const res = await fetchAllVendors();

      expect(res.success === false && res.reason).toBe('SERVER');
    });

    test('forwards 20+ vendor email searches cleanly and surfaces field validation errors or over-limit client guards', async () => {
      const twentyEmails = Array.from({ length: 20 }, (_, i) => `sales${i + 1}@cable-vendor.example.com`).join(', ');
      global.fetch = reply(200, { success: true, data: [], pagination });

      const okRes = await fetchAllVendors({ page: 1, pageSize: 100, search: twentyEmails });
      expect(okRes.success).toBe(true);

      const overLimitSearch = 'a'.repeat(2501);
      const localBlocked = await fetchAllVendors({ page: 1, pageSize: 50, search: overLimitSearch });
      expect(localBlocked.success).toBe(false);
      expect(localBlocked.success === false && localBlocked.error).toContain('2500');

      global.fetch = reply(400, {
        error: 'Invalid vendor directory query parameters.',
        errors: { search: 'search must not exceed 2500 characters.' },
      });
      const fieldErrRes = await fetchAllVendors({ page: 1, pageSize: 50, search: 'abc' });
      expect(fieldErrRes.success).toBe(false);
      expect(fieldErrRes.success === false && fieldErrRes.error).toBe(
        'Invalid vendor directory query parameters. search must not exceed 2500 characters.'
      );
    });
  });

  describe('inviteVendorsToRFQ', () => {
    test('posts the selected vendor ids and returns the updated RFQ', async () => {
      global.fetch = reply(200, { success: true, data: RFQ, invitedCount: 2 });

      const res = await inviteVendorsToRFQ('rfq-1', ['v-1', 'v-2']);

      expect(res).toEqual({ success: true, rfq: RFQ, invitedCount: 2 });
      expect(lastPath()).toBe('/api/rfqs/rfq-1/invite-vendors');
      const init = lastInit();
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({ vendorIds: ['v-1', 'v-2'] });
    });

    test('forwards non-empty excludedCount and excludedVendors from the invite response', async () => {
      const excludedVendors = [{ id: 'v-3', name: 'Third Vendor', reason: 'Category mismatch' }];
      global.fetch = reply(200, {
        success: true,
        data: RFQ,
        invitedCount: 0,
        excludedCount: 1,
        excludedVendors,
      });

      const res = await inviteVendorsToRFQ('rfq-1', ['v-3']);

      expect(res).toEqual({
        success: true,
        rfq: RFQ,
        invitedCount: 0,
        excludedCount: 1,
        excludedVendors,
      });
    });

    test('reports an error instead of inventing invitedCount when the server omits it', async () => {
      global.fetch = reply(200, { success: true, data: RFQ });

      const res = await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(res.success).toBe(false);
      expect(res.success === false && res.error).toBe(UI_STRINGS.dataLoad.inviteCountMissing);
    });

    test('attaches the session token and JSON content type', async () => {
      signIn();
      global.fetch = reply(200, { success: true, data: RFQ, invitedCount: 1 });

      await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(lastInit().headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-token',
      });
    });

    test('sends no Authorization header when there is no session', async () => {
      global.fetch = reply(200, { success: true, data: RFQ, invitedCount: 1 });

      await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(lastInit().headers).toEqual({ 'Content-Type': 'application/json' });
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(res).toEqual({ success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable });
    });

    test('names the status when the reply cannot be read', async () => {
      global.fetch = unreadable(500);

      const res = await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(res.success === false && res.error).toBe(
        formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 500 })
      );
    });

    test('reports UNAUTHORIZED for a buyer/vendor token rejected with 403', async () => {
      global.fetch = reply(403, { error: 'Forbidden.' });

      const res = await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Forbidden.' });
    });

    test('falls back to the session message on an unexplained 401', async () => {
      global.fetch = reply(401, {});

      const res = await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
    });

    test('reports VALIDATION on a 400 (e.g. an empty vendorIds array)', async () => {
      global.fetch = reply(400, { error: 'vendorIds must be a non-empty array.' });

      const res = await inviteVendorsToRFQ('rfq-1', []);

      expect(res).toEqual({ success: false, reason: 'VALIDATION', error: 'vendorIds must be a non-empty array.' });
    });

    test('reports SERVER on a 404 for an unknown RFQ', async () => {
      global.fetch = reply(404, { error: 'RFQ not found.' });

      const res = await inviteVendorsToRFQ('does-not-exist', ['v-1']);

      expect(res).toEqual({ success: false, reason: 'SERVER', error: 'RFQ not found.' });
    });

    test('reports a server fault when the body carries no RFQ', async () => {
      global.fetch = reply(200, { success: true, data: null, invitedCount: 0 });

      const res = await inviteVendorsToRFQ('rfq-1', ['v-1']);

      expect(res.success === false && res.reason).toBe('SERVER');
    });
  });
});

// ==============================================================================
// EDIT AND DELETE
// ==============================================================================
// Both are partial by design and both are organisation-scoped server-side, so the
// case that matters most is NOT_FOUND: it is what another organisation's RFQ
// reports, indistinguishable from an id that never existed.
// ==============================================================================

describe('rfqClient.updateRFQ', () => {
  const originalFetch = global.fetch;

  const RFQ: RFQItem = {
    id: '41',
    rfqNumber: 'RFQ260409000512',
    title: 'Mechanical Spares Procurement',
    category: 'Engineering Spares - Mechanical',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 0,
    targetDeliveryDate: '2026-09-30',
    budget: 0,
    createdAt: '2026-09-04T10:00:00.000Z',
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
  };

  const reply = (status: number, body: unknown) =>
    jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

  const unreadable = (status: number) =>
    jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        throw new Error('not json');
      },
    });

  const lastInit = () => (global.fetch as jest.Mock).mock.calls[0][1];
  const lastPath = () => (global.fetch as jest.Mock).mock.calls[0][0];

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('PUTs only the fields it was given and adopts the stored record', async () => {
    global.fetch = reply(200, { success: true, data: { ...RFQ, title: 'Revised' } });

    const res = await updateRFQ('RFQ260409000512', { title: 'Revised' });

    expect(res.success).toBe(true);
    expect(res.success && res.rfq.title).toBe('Revised');
    expect(lastPath()).toBe('/api/rfqs/RFQ260409000512');
    expect(lastInit().method).toBe('PUT');
    expect(JSON.parse(lastInit().body)).toEqual({ title: 'Revised' });
  });

  test('attaches the session token when one is held', async () => {
    authClient.setSession(
      { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = reply(200, { success: true, data: RFQ });

    await updateRFQ('41', { status: 'In Evaluation' });

    expect(lastInit().headers.Authorization).toBe('Bearer jwt-token');
    expect(lastInit().headers['Content-Type']).toBe('application/json');
  });

  test('sends no Authorization header when there is no session', async () => {
    global.fetch = reply(200, { success: true, data: RFQ });

    await updateRFQ('41', { status: 'In Evaluation' });

    expect(lastInit().headers.Authorization).toBeUndefined();
  });

  // An identifier is part of the path, so it cannot be allowed to alter it.
  test('encodes the identifier into the path', async () => {
    global.fetch = reply(200, { success: true, data: RFQ });

    await updateRFQ('../bootstrap', { title: 'Revised' });

    expect(lastPath()).toBe('/api/rfqs/..%2Fbootstrap');
  });

  test('reports an unreachable API rather than claiming the edit was saved', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res).toEqual({
      success: false,
      reason: 'NETWORK',
      error: UI_STRINGS.auth.networkUnreachable,
    });
  });

  test('names the status when the reply cannot be read', async () => {
    global.fetch = unreadable(502);

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res.success === false && res.error).toBe(
      formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 502 })
    );
  });

  test('reports an expired session on a 401', async () => {
    global.fetch = reply(401, { error: 'Token expired.' });

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Token expired.' });
  });

  test('falls back to the session message on an unexplained 403', async () => {
    global.fetch = reply(403, {});

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
  });

  // Another organisation's RFQ answers exactly as a nonexistent one does.
  test('reports a 404 as not found', async () => {
    global.fetch = reply(404, { error: 'No such RFQ.' });

    const res = await updateRFQ('RFQ-OTHER-ORG', { title: 'Rewritten' });

    expect(res).toEqual({ success: false, reason: 'NOT_FOUND', error: 'No such RFQ.' });
  });

  test('falls back to the not-found message when the server sends none', async () => {
    global.fetch = reply(404, {});

    const res = await updateRFQ('nope', { title: 'Revised' });

    expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.notFoundMessage);
  });

  test('passes field errors through on a 400', async () => {
    global.fetch = reply(400, {
      error: 'The edit was rejected.',
      fieldErrors: { deliveryPincode: 'PIN Code must be 6 digits.' },
    });

    const res = await updateRFQ('41', { deliveryPincode: '!!' });

    expect(res).toEqual({
      success: false,
      reason: 'VALIDATION',
      error: 'The edit was rejected.',
      fieldErrors: { deliveryPincode: 'PIN Code must be 6 digits.' },
    });
  });

  test('reports a server fault on a 500', async () => {
    global.fetch = reply(500, { error: 'Query failed.' });

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res.success === false && res.reason).toBe('SERVER');
    expect(res.success === false && res.error).toBe('Query failed.');
  });

  test('falls back to a default message when the server sends none', async () => {
    global.fetch = reply(500, {});

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res.success === false && res.error).toBe(UI_STRINGS.rfqEdit.saveFailed);
  });

  // A 200 with no record would leave the caller reporting success over an edit
  // that may not have been written.
  test('rejects a 200 that carries no record', async () => {
    global.fetch = reply(200, { success: true });

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res.success === false && res.reason).toBe('SERVER');
  });

  test('rejects a 200 whose body denies success', async () => {
    global.fetch = reply(200, { success: false, data: RFQ, error: 'Not saved.' });

    const res = await updateRFQ('41', { title: 'Revised' });

    expect(res.success === false && res.error).toBe('Not saved.');
  });

  test('sends line items and attachments when the edit changed them', async () => {
    global.fetch = reply(200, { success: true, data: RFQ });
    const items = [
      {
        id: 'e1',
        itemName: 'Gate valve',
        quantity: 9,
        unit: 'Nos',
        targetDate: '2026-10-01',
        technicalSpecs: '',
        confidence: 0,
        category: 'Hoses, Valves & Fittings',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Hoses, Valves & Fittings',
      },
    ];

    await updateRFQ('41', { extractedEntities: items, attachments: [] });

    expect(JSON.parse(lastInit().body)).toEqual({ extractedEntities: items, attachments: [] });
  });
});

describe('rfqClient.deleteRFQ', () => {
  const originalFetch = global.fetch;

  const reply = (status: number, body: unknown) =>
    jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

  const lastInit = () => (global.fetch as jest.Mock).mock.calls[0][1];
  const lastPath = () => (global.fetch as jest.Mock).mock.calls[0][0];

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('DELETEs the RFQ and returns the number that was removed', async () => {
    global.fetch = reply(200, { success: true, data: { rfqNumber: 'RFQ260409000512' } });

    const res = await deleteRFQ('41');

    expect(res).toEqual({ success: true, rfqNumber: 'RFQ260409000512' });
    expect(lastPath()).toBe('/api/rfqs/41');
    expect(lastInit().method).toBe('DELETE');
  });

  // The row still has to be dropped even if the response omitted the echo.
  test('falls back to the identifier it was asked to delete', async () => {
    global.fetch = reply(200, { success: true });

    const res = await deleteRFQ('RFQ260409000512');

    expect(res).toEqual({ success: true, rfqNumber: 'RFQ260409000512' });
  });

  test('attaches the session token when one is held', async () => {
    authClient.setSession(
      { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = reply(200, { success: true, data: { rfqNumber: 'R1' } });

    await deleteRFQ('R1');

    expect(lastInit().headers).toEqual({ Authorization: 'Bearer jwt-token' });
  });

  test('sends no headers when there is no session', async () => {
    global.fetch = reply(200, { success: true, data: { rfqNumber: 'R1' } });

    await deleteRFQ('R1');

    expect(lastInit().headers).toEqual({});
  });

  test('encodes the identifier into the path', async () => {
    global.fetch = reply(200, { success: true, data: { rfqNumber: 'R1' } });

    await deleteRFQ('../bootstrap');

    expect(lastPath()).toBe('/api/rfqs/..%2Fbootstrap');
  });

  test('reports an unreachable API rather than dropping the row', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

    const res = await deleteRFQ('41');

    expect(res).toEqual({
      success: false,
      reason: 'NETWORK',
      error: UI_STRINGS.auth.networkUnreachable,
    });
  });

  test('names the status when the reply cannot be read', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => {
        throw new Error('not json');
      },
    });

    const res = await deleteRFQ('41');

    expect(res.success === false && res.error).toBe(
      formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 503 })
    );
  });

  test('reports an expired session on a 401', async () => {
    global.fetch = reply(401, { error: 'Missing token.' });

    const res = await deleteRFQ('41');

    expect(res).toEqual({ success: false, reason: 'UNAUTHORIZED', error: 'Missing token.' });
  });

  test('falls back to the session message on an unexplained 403', async () => {
    global.fetch = reply(403, {});

    const res = await deleteRFQ('41');

    expect(res.success === false && res.error).toBe(UI_STRINGS.auth.sessionExpired);
  });

  // The case that matters: deleting another organisation's RFQ must not appear
  // to have worked.
  test('reports a 404 as not found', async () => {
    global.fetch = reply(404, { error: 'No such RFQ.' });

    const res = await deleteRFQ('RFQ-OTHER-ORG');

    expect(res).toEqual({ success: false, reason: 'NOT_FOUND', error: 'No such RFQ.' });
  });

  test('falls back to the not-found message when the server sends none', async () => {
    global.fetch = reply(404, {});

    const res = await deleteRFQ('nope');

    expect(res.success === false && res.error).toBe(UI_STRINGS.rfqDetails.notFoundMessage);
  });

  test('reports a server fault on a 500', async () => {
    global.fetch = reply(500, { error: 'Delete failed.' });

    const res = await deleteRFQ('41');

    expect(res).toEqual({ success: false, reason: 'SERVER', error: 'Delete failed.' });
  });

  test('falls back to a default message when the server sends none', async () => {
    global.fetch = reply(500, {});

    const res = await deleteRFQ('41');

    expect(res.success === false && res.error).toBe(UI_STRINGS.rfqEdit.deleteFailed);
  });

  test('rejects a 200 whose body denies success', async () => {
    global.fetch = reply(200, { success: false, error: 'Not deleted.' });

    const res = await deleteRFQ('41');

    expect(res.success === false && res.error).toBe('Not deleted.');
  });
});

describe('rfqClient.downloadQuoteAttachment', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('downloads an attachment from the encoded RFQ endpoint', async () => {
    const urlSpy = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:quote-file');
    const blob = new Blob(['quote document']);
    global.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => blob });

    await expect(downloadQuoteAttachment('RFQ/1', {
      id: 'attachment/1',
      fileName: 'quote.pdf',
      mimeType: 'application/pdf',
      size: 10,
      uploadedAt: '2026-10-10',
    })).resolves.toEqual({ success: true, url: 'blob:quote-file' });
    expect(global.fetch).toHaveBeenCalledWith('/api/rfqs/RFQ%2F1/quote-attachments/attachment%2F1', { headers: {} });
    expect(urlSpy).toHaveBeenCalledWith(blob);

    // Inline view blob fetch appends ?inline=true
    const inlineResult = await fetchQuoteAttachmentBlob('RFQ/1', {
      id: 'attachment/1',
      fileName: 'quote.pdf',
      mimeType: 'application/pdf',
      size: 10,
      uploadedAt: '2026-10-10',
    }, { inline: true });
    expect(inlineResult).toEqual({ success: true, blob, contentType: null });
    expect(global.fetch).toHaveBeenLastCalledWith(
      '/api/rfqs/RFQ%2F1/quote-attachments/attachment%2F1?inline=true',
      { headers: {} }
    );
  });

  test('returns a server message or a useful fallback when the download is rejected', async () => {
    const attachment = { id: 'a1', fileName: 'quote.pdf', mimeType: 'application/pdf', size: 10, uploadedAt: '' };
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Attachment expired' }) })
      .mockResolvedValueOnce({ ok: false, json: async () => { throw new Error('not JSON'); } });

    await expect(downloadQuoteAttachment('1', attachment))
      .resolves.toEqual({ success: false, error: 'Attachment expired' });
    await expect(downloadQuoteAttachment('1', attachment))
      .resolves.toEqual({ success: false, error: 'The bid document could not be downloaded.' });
  });

  test('returns a network error when the attachment request fails', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    const errorLog = jest.spyOn(logger, 'error');

    await expect(downloadQuoteAttachment('1', {
      id: 'a1',
      fileName: 'quote.pdf',
      mimeType: 'application/pdf',
      size: 10,
      uploadedAt: '',
    })).resolves.toEqual({ success: false, error: UI_STRINGS.auth.networkUnreachable });
    expect(errorLog).toHaveBeenCalledWith(
      'Quote attachment download request failed',
      expect.objectContaining({ errorName: 'Error', errorMessage: 'offline' }),
      'RFQ_CLIENT'
    );
  });
});

describe('rfqClient inquiry APIs', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('submits an inquiry and returns the created data', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { id: 'inq-1' }, rfq: { id: 'rfq-1' } }),
    });

    await expect(submitRFQInquiry('RFQ/1', { message: 'Please clarify delivery', vendorName: 'Acme' }))
      .resolves.toEqual({ success: true, data: { id: 'inq-1' }, rfq: { id: 'rfq-1' } });
    expect(global.fetch).toHaveBeenCalledWith('/api/rfqs/RFQ%2F1/inquiries', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ message: 'Please clarify delivery', vendorName: 'Acme' }),
    }));
  });

  test('returns an API message or a default when inquiry submission fails', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Inquiry rejected' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: false }) });

    await expect(submitRFQInquiry('1', { message: 'Question' }))
      .resolves.toEqual({ success: false, error: 'Inquiry rejected' });
    await expect(submitRFQInquiry('1', { message: 'Question' }))
      .resolves.toEqual({ success: false, error: 'Failed to submit inquiry.' });
  });

  test('returns a network error when inquiry submission throws a non-Error value', async () => {
    global.fetch = jest.fn().mockRejectedValue(null);
    const errorLog = jest.spyOn(logger, 'error');

    await expect(submitRFQInquiry('1', { message: 'Question' }))
      .resolves.toEqual({ success: false, error: 'Network error submitting inquiry.' });
    expect(errorLog).toHaveBeenCalledWith(
      'RFQ inquiry submission request failed',
      expect.objectContaining({ errorName: 'UnknownError', errorMessage: 'Unknown request failure' }),
      'RFQ_CLIENT'
    );
  });

  test('replies to an inquiry and returns updated records', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { id: 'inq-1' }, rfq: { id: 'rfq-1' } }),
    });

    await expect(replyToRFQInquiry('RFQ 1', 'inq/1', { reply: 'Delivery is 10 days', repliedBy: 'Buyer' }))
      .resolves.toEqual({ success: true, data: { id: 'inq-1' }, rfq: { id: 'rfq-1' } });
    expect(global.fetch).toHaveBeenCalledWith('/api/rfqs/RFQ%201/inquiries/inq%2F1/reply', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ reply: 'Delivery is 10 days', repliedBy: 'Buyer' }),
    }));
  });

  test('returns API failures and network failures for inquiry replies', async () => {
    const errorLog = jest.spyOn(logger, 'error');
    global.fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({ success: false, error: 'Reply rejected' }) });
    await expect(replyToRFQInquiry('1', '2', { reply: 'Reply' }))
      .resolves.toEqual({ success: false, error: 'Reply rejected' });

    global.fetch = jest.fn().mockRejectedValue(new Error('Offline'));
    await expect(replyToRFQInquiry('1', '2', { reply: 'Reply' }))
      .resolves.toEqual({ success: false, error: 'Offline' });
    expect(errorLog).toHaveBeenCalledWith(
      'RFQ inquiry reply request failed',
      expect.objectContaining({ errorName: 'Error', errorMessage: 'Offline' }),
      'RFQ_CLIENT'
    );
  });
});

describe('rfqClient.requestVendorCategoryUpdateEmail', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('successfully sends category update email with auth token', async () => {
    authClient.setSession(
      { id: 'usr-1', email: 'buyer@procucev.com', name: 'Buyer', role: 'buyer', orgId: 'o1', orgName: 'Org' },
      'sample-jwt-token'
    );

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, deliveryStatus: 'queued', message: 'Email queued successfully.' }),
    });

    const res = await requestVendorCategoryUpdateEmail({
      vendorId: 'v-123',
      vendorEmail: 'vendor@abc.com',
      vendorName: 'ABC Corp',
      rfqCategory: 'Mechanical',
      rfqTitle: 'Pumps Requisition',
    });

    expect(res).toMatchObject({ success: true, deliveryStatus: 'queued', message: 'Email queued successfully.' });
    expect(res.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(global.fetch).toHaveBeenCalledWith('/api/rfqs/request-vendor-category-update', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer sample-jwt-token',
        'Content-Type': 'application/json',
      }),
    }));
    const requestOptions = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(JSON.parse(requestOptions.body)).toMatchObject({
      idempotencyKey: res.idempotencyKey,
      vendorId: 'v-123',
    });
  });

  test('reuses a caller idempotency key and preserves provider acceptance', async () => {
    const idempotencyKey = 'a24d35b5-7276-4652-8b6a-121aa3ab222f';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, deliveryStatus: 'sent', message: 'Accepted.' }),
    });

    await expect(requestVendorCategoryUpdateEmail({ vendorEmail: 'vendor@example.test', idempotencyKey }))
      .resolves.toMatchObject({ success: true, deliveryStatus: 'sent', idempotencyKey });
    const requestOptions = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(JSON.parse(requestOptions.body).idempotencyKey).toBe(idempotencyKey);
  });

  test('handles server failure response cleanly', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ success: false, error: 'Target vendor email or valid vendorId is required.' }),
    });

    const res = await requestVendorCategoryUpdateEmail({});
    expect(res).toMatchObject({ success: false, error: 'Target vendor email or valid vendorId is required.' });
    expect(res.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
  });

  test('handles network throw gracefully', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('Network offline'));
    const errorLog = jest.spyOn(logger, 'error');

    const res = await requestVendorCategoryUpdateEmail({ vendorEmail: 'v@abc.com' });
    expect(res).toMatchObject({ success: false, error: 'Network offline' });
    expect(res.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(errorLog).toHaveBeenCalledWith(
      'Vendor category update request failed',
      expect.objectContaining({ errorName: 'Error', errorMessage: 'Network offline' }),
      'RFQ_CLIENT'
    );
  });

  describe('extendRFQ', () => {
    test('successfully extends RFQ deadline by one day', async () => {
      const mockUpdatedRfq = { id: 'rfq-1', rfqNumber: 'RFQ-001', isExtended: true, extensionHours: 24, closingDeadline: '2026-11-01T00:00:00Z' };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: mockUpdatedRfq }),
      });

      const res = await extendRFQ('rfq-1', 1);
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.rfq).toEqual(mockUpdatedRfq);
      }
      expect(global.fetch).toHaveBeenCalledWith('/api/rfqs/rfq-1/extend', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ days: 1 }),
      }));
    });

    test('returns network error when fetch rejects', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Connection lost'));
      const res = await extendRFQ('rfq-1', 1);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.reason).toBe('NETWORK');
        expect(res.error).toBe(UI_STRINGS.auth.networkUnreachable);
      }
    });

    test('returns network error when json parsing fails', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => { throw new Error('Bad gateway'); },
      });
      const res = await extendRFQ('rfq-1', 3);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.reason).toBe('NETWORK');
      }
    });

    test('returns unauthorized when status is 401', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ success: false, error: 'Session expired' }),
      });
      const res = await extendRFQ('rfq-1', 1);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.reason).toBe('UNAUTHORIZED');
        expect(res.error).toBe('Session expired');
      }
    });

    test('returns not found when status is 404', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ success: false, error: 'RFQ not found' }),
      });
      const res = await extendRFQ('rfq-999', 1);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.reason).toBe('NOT_FOUND');
      }
    });

    test('returns validation error on 400 rejection', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ success: false, error: 'Already extended' }),
      });
      const res = await extendRFQ('rfq-1', 1);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.reason).toBe('VALIDATION');
        expect(res.error).toBe('Already extended');
      }
    });

    test('returns server error on 500 rejection', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ success: false, error: 'Internal failure' }),
      });
      const res = await extendRFQ('rfq-1', 1);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.reason).toBe('SERVER');
        expect(res.error).toBe('Internal failure');
      }
    });
  });

  describe('rfqClient.classifyLineItems', () => {
    test('returns empty draft on empty items array', async () => {
      const res = await classifyLineItems([]);
      expect(res.success).toBe(true);
      expect(res.data?.extractedEntities).toEqual([]);
    });

    test('handles single-batch classification (<= 50 items) and calls onProgress', async () => {
      const mockEntities = [
        {
          id: 'item-1',
          itemName: 'Sugar Refined',
          quantity: 10,
          unit: 'kg',
          targetDate: '2026-11-01',
          technicalSpecs: 'Refined sugar 1kg pack',
          category: 'Food & Beverages',
          majorCategory: 'Others – New Product',
          minorCategory: 'Food & Beverages',
          confidence: 0.9,
        },
      ];

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            title: '',
            category: 'Others – New Product',
            extractedEntities: mockEntities,
          },
        }),
      });

      const onProgress = jest.fn();
      const res = await classifyLineItems(
        [
          {
            id: 'item-1',
            itemName: 'Sugar Refined',
            quantity: 10,
            unit: 'kg',
            targetDate: '2026-11-01',
            technicalSpecs: 'Refined sugar 1kg pack',
            category: '',
            majorCategory: '',
            minorCategory: '',
            confidence: 0,
          },
        ],
        onProgress
      );

      expect(res.success).toBe(true);
      expect(res.data?.extractedEntities).toHaveLength(1);
      expect(res.data?.extractedEntities[0].majorCategory).toBe('Others – New Product');
      expect(res.data?.extractedEntities[0].minorCategory).toBe('Food & Beverages');
      expect(onProgress).toHaveBeenCalledWith({ processed: 1, total: 1, percent: 100 });
    });

    test('handles multi-batch classification for 100 and 279 items, reporting incremental progress', async () => {
      const totalCount = 279;
      const items = Array.from({ length: totalCount }, (_, i) => ({
        id: `row-${i + 1}`,
        itemName: `Grocery Item ${i + 1}`,
        quantity: i + 1,
        unit: 'kg',
        targetDate: '2026-12-01',
        technicalSpecs: `Spec for item ${i + 1}`,
        category: '',
        majorCategory: '',
        minorCategory: '',
        confidence: 0,
      }));

      global.fetch = jest.fn().mockImplementation((_, opts) => {
        const body = JSON.parse(opts.body);
        const batchEntities = body.lineItems.map((li: any) => ({
          id: li.id,
          itemName: li.itemName,
          quantity: li.quantity,
          unit: li.unit,
          targetDate: li.targetDate,
          technicalSpecs: li.technicalSpecs,
          category: 'Food & Beverages',
          majorCategory: 'Others – New Product',
          minorCategory: 'Food & Beverages',
          confidence: 0.95,
        }));
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: {
              extractedEntities: batchEntities,
            },
          }),
        });
      });

      const progressUpdates: Array<{ processed: number; total: number; percent: number }> = [];
      const res = await classifyLineItems(items, (prog) => {
        progressUpdates.push(prog);
      });

      expect(res.success).toBe(true);
      expect(res.data?.extractedEntities).toHaveLength(279);
      expect(res.data?.extractedEntities[0].id).toBe('row-1');
      expect(res.data?.extractedEntities[278].id).toBe('row-279');
      expect(res.data?.extractedEntities[0].majorCategory).toBe('Others – New Product');
      expect(res.data?.extractedEntities[0].minorCategory).toBe('Food & Beverages');
      expect(res.data?.extractedEntities[0].quantity).toBe(1);
      expect(res.data?.extractedEntities[278].quantity).toBe(279);

      // Verify batching took 6 chunks (50 * 5 + 29 = 279)
      expect(global.fetch).toHaveBeenCalledTimes(6);
      expect(progressUpdates.length).toBe(6);
      expect(progressUpdates[progressUpdates.length - 1]).toEqual({
        processed: 279,
        total: 279,
        percent: 100,
      });
    });

    test('handles single-batch network failure', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
      const res = await classifyLineItems([
        {
          id: '1',
          itemName: 'Item 1',
          quantity: 1,
          unit: 'nos',
          targetDate: '',
          technicalSpecs: '',
          category: '',
          majorCategory: '',
          minorCategory: '',
          confidence: 0,
        },
      ]);
      expect(res.success).toBe(false);
      expect(res.error).toBe(UI_STRINGS.auth.networkUnreachable);
    });

    test('handles single-batch 500 error', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ success: false, error: 'Server exploded' }),
      });
      const res = await classifyLineItems([
        {
          id: '1',
          itemName: 'Item 1',
          quantity: 1,
          unit: 'nos',
          targetDate: '',
          technicalSpecs: '',
          category: '',
          majorCategory: '',
          minorCategory: '',
          confidence: 0,
        },
      ]);
      expect(res.success).toBe(false);
    });

    test('handles partial batch failures in multi-batch without losing successful items', async () => {
      const items = Array.from({ length: 60 }, (_, i) => ({
        id: `item-${i + 1}`,
        itemName: `Item ${i + 1}`,
        quantity: 1,
        unit: 'nos',
        targetDate: '',
        technicalSpecs: '',
        category: '',
        majorCategory: '',
        minorCategory: '',
        confidence: 0,
      }));

      let callCount = 0;
      global.fetch = jest.fn().mockImplementation((_, opts) => {
        callCount++;
        if (callCount === 1) {
          // First batch of 50 succeeds
          const body = JSON.parse(opts.body);
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                extractedEntities: body.lineItems.map((li: any) => ({
                  id: li.id,
                  itemName: li.itemName,
                  majorCategory: 'Others – New Product',
                  minorCategory: 'Food & Beverages',
                })),
              },
            }),
          });
        }
        // Second batch fails
        return Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({ success: false }),
        });
      });

      const res = await classifyLineItems(items);
      // The 10 items in the failed batch are unclassified, so the call must not report success
      // with only the first 50 rows.
      expect(res.success).toBe(false);
      expect(res.error).toBe(formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: 500 }));
      expect(res.data).toBeUndefined();
    });

    test('reports an error when a later batch replies 200 with success false', async () => {
      const items = Array.from({ length: 60 }, (_, i) => ({
        id: `item-${i + 1}`,
        itemName: `Item ${i + 1}`,
        quantity: 1,
        unit: 'nos',
        targetDate: '',
        technicalSpecs: '',
        category: '',
        majorCategory: '',
        minorCategory: '',
        confidence: 0,
      }));

      let callCount = 0;
      global.fetch = jest.fn().mockImplementation((_, opts) => {
        callCount++;
        if (callCount === 1) {
          const body = JSON.parse(opts.body);
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                extractedEntities: body.lineItems.map((li: { id: string; itemName: string }) => ({
                  id: li.id,
                  itemName: li.itemName,
                })),
              },
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: false, error: 'Batch rejected.' }),
        });
      });

      const res = await classifyLineItems(items);

      expect(res.success).toBe(false);
      expect(res.error).toBe('Batch rejected.');
    });

    test('handles total network failure in multi-batch mode', async () => {
      const items = Array.from({ length: 60 }, (_, i) => ({
        id: `item-${i + 1}`,
        itemName: `Item ${i + 1}`,
        quantity: 1,
        unit: 'nos',
        targetDate: '',
        technicalSpecs: '',
        category: '',
        majorCategory: '',
        minorCategory: '',
        confidence: 0,
      }));

      global.fetch = jest.fn().mockRejectedValue(new Error('connection reset'));
      const res = await classifyLineItems(items);
      expect(res.success).toBe(false);
      expect(res.error).toBe(UI_STRINGS.auth.networkUnreachable);
    });
  });

  describe('rfqClient.fetchVendorRfqCredits', () => {
    test('fetches credits for authenticated vendor with default me', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: { vendorId: 'v1', freeCreditsUsed: 2, freeCreditsLimit: 5, freeCreditsRemaining: 3, hasUnlimitedAccess: false },
        }),
      });

      const res = await fetchVendorRfqCredits();
      expect(res.success).toBe(true);
      expect(res.data?.freeCreditsRemaining).toBe(3);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/rfq-credits',
        expect.objectContaining({ method: 'GET' })
      );
    });

    test('fetches credits for specific vendor id', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: { vendorId: 'vendor-123' },
        }),
      });

      const res = await fetchVendorRfqCredits('vendor-123');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/vendor-123/rfq-credits',
        expect.objectContaining({ method: 'GET' })
      );
    });

    test('handles API error response', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ success: false, error: 'Unauthorized vendor' }),
      });

      const res = await fetchVendorRfqCredits();
      expect(res.success).toBe(false);
      expect(res.error).toBe('Unauthorized vendor');
    });

    test('handles network failure', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('fetch failed'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await fetchVendorRfqCredits();
      expect(res.success).toBe(false);
      expect(res.error).toBe('fetch failed');
      expect(errorLog).toHaveBeenCalledWith(
        'Vendor RFQ credit request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'fetch failed' }),
        'RFQ_CLIENT'
      );

      errorLog.mockClear();
      global.fetch = jest.fn().mockRejectedValue(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      const abortedRes = await fetchVendorRfqCredits();
      expect(abortedRes.success).toBe(false);
      expect(errorLog).not.toHaveBeenCalled();
    });
  });

  describe('rfqClient.downloadAndUnlockRFQ', () => {
    test('successfully unlocks and downloads RFQ', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: { id: 'RFQ-001', title: 'Test RFQ' },
          unlocked: true,
          alreadyUnlocked: false,
          freeCreditsRemaining: 2,
        }),
      });

      const res = await downloadAndUnlockRFQ('RFQ-001');
      expect(res.success).toBe(true);
      expect(res.unlocked).toBe(true);
      expect(res.freeCreditsRemaining).toBe(2);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/rfqs/RFQ-001/download',
        expect.objectContaining({ method: 'POST' })
      );
    });

    test('handles exhausted credits error', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        json: async () => ({
          success: false,
          error: 'Free download limit reached.',
          exhausted: true,
          freeCreditsRemaining: 0,
        }),
      });

      const res = await downloadAndUnlockRFQ('RFQ-001');
      expect(res.success).toBe(false);
      expect(res.exhausted).toBe(true);
      expect(res.error).toBe('Free download limit reached.');
    });

    test('handles network failure', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await downloadAndUnlockRFQ('RFQ-001');
      expect(res.success).toBe(false);
      expect(res.error).toBe('timeout');
      expect(errorLog).toHaveBeenCalledWith(
        'RFQ unlock request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'timeout' }),
        'RFQ_CLIENT'
      );
    });

    test('handles default fallbacks for credits and unlock when error properties are omitted', async () => {
      // vendorId === 'me'
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: { vendorId: 'me' } }),
      });
      await fetchVendorRfqCredits('me');
      expect(global.fetch).toHaveBeenCalledWith('/api/vendors/rfq-credits', expect.anything());

      // fetchVendorRfqCredits error without message or body.error
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ success: false }),
      });
      const credErr = await fetchVendorRfqCredits();
      expect(credErr.error).toBe('Failed to fetch vendor RFQ credits.');

      global.fetch = jest.fn().mockRejectedValue('unknown throw');
      const credThrow = await fetchVendorRfqCredits();
      expect(credThrow.error).toBe('Network error fetching RFQ credits.');

      // downloadAndUnlockRFQ error without message or body.error
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ success: false }),
      });
      const dlErr = await downloadAndUnlockRFQ('RFQ-1');
      expect(dlErr.error).toBe('Failed to download RFQ.');
      expect(dlErr.exhausted).toBe(false);

      global.fetch = jest.fn().mockRejectedValue('unknown throw');
      const dlThrow = await downloadAndUnlockRFQ('RFQ-1');
      expect(dlThrow.error).toBe('Network error downloading RFQ.');
    });
  });

  describe('rfqClient.withVendorFetchSignal', () => {
    const originalFetch = global.fetch;
    afterEach(() => {
      global.fetch = originalFetch;
    });

    test('forwards AbortSignal to fetch and returns ABORTED when cancelled', async () => {
      const controller = new AbortController();
      const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
      global.fetch = jest.fn().mockImplementation((_url, init) => {
        expect(init.signal).toBe(controller.signal);
        controller.abort();
        return Promise.reject(abortErr);
      });

      const res = await withVendorFetchSignal(controller.signal, () =>
        fetchAllVendors({ page: 1, pageSize: 20, search: 'l' })
      );

      expect(res).toEqual({
        success: false,
        reason: 'ABORTED',
        error: UI_STRINGS.auth.requestCancelled,
      });

      // Signal scope does not leak to subsequent calls outside withVendorFetchSignal
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 } }),
      });
      await fetchAllVendors({ page: 1, pageSize: 20 });
      expect((global.fetch as jest.Mock).mock.calls[0][1].signal).toBeUndefined();
    });
  });

  describe('rfqClient.fetchBuyerDashboardVendorSummary', () => {
    test('returns vendor counts and category distribution on 200 OK', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue('tok-123');
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          yourVendorsCount: 11,
          procucevNetworkVendorsCount: 2032,
          networkCategoryCounts: { pipes: 120 },
          snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
        }),
      });

      const res = await fetchBuyerDashboardVendorSummary();
      expect(res).toEqual({
        yourVendorsCount: 11,
        procucevNetworkVendorsCount: 2032,
        networkCategoryCounts: { pipes: 120 },
        snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
      });

      const controller = new AbortController();
      const metricsPayload = {
        activeRfqsCount: 81,
        yourQuotesReceived: 8,
        procucevQuotesSourced: 15,
        yourVendorsInvited: 18,
        procucevVendorsInvited: 24,
        rfqInvitedBreakdown: [],
        rfqCategoryCounts: {},
        invitedCategoryCounts: {},
      };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          yourVendorsCount: 71,
          procucevNetworkVendorsCount: 633801,
          networkCategoryCounts: { pipes: 120 },
          snapshotCutoffDate: '2026-12-15',
          suppliersRfqMetrics: metricsPayload,
        }),
      });
      const withFilters = await fetchBuyerDashboardVendorSummary({
        dateRange: '30d',
        category: 'Laptops',
        signal: controller.signal,
      });
      expect(withFilters?.yourVendorsCount).toBe(71);
      expect(withFilters?.suppliersRfqMetrics).toEqual(metricsPayload);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/buyer-dashboard-summary?dateRange=30d&category=Laptops',
        expect.objectContaining({ signal: controller.signal })
      );
    });

    test('returns null on non-OK HTTP response or network failure', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue(null);
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 });
      expect(await fetchBuyerDashboardVendorSummary()).toBeNull();

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({}),
      });
      expect(await fetchBuyerDashboardVendorSummary()).toEqual({
        yourVendorsCount: 0,
        procucevNetworkVendorsCount: 0,
        networkCategoryCounts: {},
        snapshotCutoffDate: null,
      });

      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      clearBuyerVendorSummaryCache();
      global.fetch = jest.fn().mockRejectedValue(abortErr);
      expect(await fetchBuyerDashboardVendorSummary()).toBeNull();

      clearBuyerVendorSummaryCache();
      global.fetch = jest.fn().mockRejectedValue(new Error('Network down'));
      expect(await fetchBuyerDashboardVendorSummary()).toBeNull();
    });

    test('deduplicates concurrent vendor summary requests, invalidates on mutation, and returns active/inactive counts', async () => {
      clearBuyerVendorSummaryCache();
      jest.spyOn(authClient, 'getToken').mockReturnValue('token-vendor-sum');
      let resolveFetch!: (val: unknown) => void;
      global.fetch = jest.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          })
      ) as unknown as typeof fetch;

      const opts = {
        dateRange: '7d' as const,
        category: 'IT',
        status: 'ACTIVE',
        search: 'Apex',
        sourcingMode: 'mode_1',
        startDate: '2026-12-01',
        endDate: '2026-12-15',
      };
      expect(getCachedBuyerDashboardVendorSummary(opts)).toBeNull();
      const p1 = fetchBuyerDashboardVendorSummary(opts);
      const p2 = fetchBuyerDashboardVendorSummary(opts);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      resolveFetch({
        ok: true,
        json: async () => ({
          yourVendorsCount: 42,
          yourVendorsActiveCount: 39,
          yourVendorsInactiveCount: 3,
          procucevNetworkVendorsCount: 633801,
          networkCategoryCounts: { it: 100 },
        }),
      });
      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1?.yourVendorsActiveCount).toBe(39);
      expect(res1?.yourVendorsInactiveCount).toBe(3);
      expect(res2?.yourVendorsCount).toBe(42);
      expect(getCachedBuyerDashboardVendorSummary(opts)?.yourVendorsCount).toBe(42);

      // Cached hit within TTL
      await fetchBuyerDashboardVendorSummary(opts);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // Mutation busts cache
      recordApiMutation();
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ yourVendorsCount: 43, procucevNetworkVendorsCount: 633801, networkCategoryCounts: {} }),
      }) as unknown as typeof fetch;
      const updated = await fetchBuyerDashboardVendorSummary(opts);
      expect(updated?.yourVendorsCount).toBe(43);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('rfqClient.fetchBuyerRfqSummary', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
      clearBuyerRfqSummaryCache();
    });

    afterEach(() => {
      global.fetch = originalFetch;
      clearBuyerRfqSummaryCache();
      jest.restoreAllMocks();
    });

    test('returns null without auth token or when HTTP/network fails', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue(null);
      expect(await fetchBuyerRfqSummary()).toBeNull();

      jest.spyOn(authClient, 'getToken').mockReturnValue('token-rfq-summary');
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 }) as unknown as typeof fetch;
      expect(await fetchBuyerRfqSummary({ dateRange: 'all' })).toBeNull();

      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as unknown as typeof fetch;
      expect(await fetchBuyerRfqSummary({ dateRange: 'all' })).toBeNull();

      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      global.fetch = jest.fn().mockRejectedValue(abortErr) as unknown as typeof fetch;
      expect(await fetchBuyerRfqSummary({ bypassCache: true })).toBeNull();

      global.fetch = jest.fn().mockRejectedValue(new Error('Network down')) as unknown as typeof fetch;
      expect(await fetchBuyerRfqSummary({ bypassCache: true })).toBeNull();
    });

    test('fetches /api/rfqs/summary with filter params, deduplicates concurrent calls, and busts cache on mutation', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue('token-rfq-summary');
      let resolveFetch!: (val: unknown) => void;
      global.fetch = jest.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          })
      ) as unknown as typeof fetch;

      const opts = { dateRange: 'all' as const, category: 'IT', sourcingMode: 'mode_0', startDate: '2026-12-01', endDate: '2026-12-15' };
      const p1 = fetchBuyerRfqSummary(opts);
      const p2 = fetchBuyerRfqSummary(opts);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      resolveFetch({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            totalRFQs: 16,
            activeRFQs: 16,
            awaitingQuotes: 10,
            totalQuotesReceived: 11,
            totalBudget: 900000,
            averageQuotesPerRFQ: 0.7,
            byStatus: { CLOSED: 16 },
            bySourcingMode: { mode_0: 7, mode_1: 8, mode_2: 1 },
            bySource: {},
            followUps: { vendorsInvited: 2001, vendorsResponded: 6, calls: 0, callsConnected: 0, whatsapp: 0, whatsappRead: 0, sms: 0 },
          },
        }),
      });
      const [s1, s2] = await Promise.all([p1, p2]);
      expect(s1?.totalQuotesReceived).toBe(11);
      expect(s2?.totalRFQs).toBe(16);

      // Cached hit within TTL
      await fetchBuyerRfqSummary(opts);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // Mutation busts cache
      recordApiMutation();
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            totalRFQs: 17,
            activeRFQs: 17,
            awaitingQuotes: 11,
            totalQuotesReceived: 11,
            totalBudget: 950000,
            averageQuotesPerRFQ: 0.6,
            byStatus: {},
            bySourcingMode: {},
            bySource: {},
            followUps: { vendorsInvited: 2001, vendorsResponded: 6, calls: 0, callsConnected: 0, whatsapp: 0, whatsappRead: 0, sms: 0 },
          },
        }),
      }) as unknown as typeof fetch;
      const updated = await fetchBuyerRfqSummary(opts);
      expect(updated?.totalRFQs).toBe(17);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });
});
