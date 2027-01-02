const request = require('supertest');
const app = require('../src/app');
const gemini = require('../src/services/geminiService');
const { GEMINI_CONFIG, EXTRACTION_REASON_MESSAGES, EMAIL_INGESTION_STATUS } = require('../src/config/constants');
const { authHeader } = require('./testHelpers');
const { PLAIN_REQUISITION_EML, EMPTY_BODY_EML, toBase64 } = require('./fixtures/sampleRequisitionEmail');

const { EXTRACTION_STATUS } = gemini;

/** Shape a Gemini generateContent success payload around a JSON string. */
function geminiReply(jsonText) {
  return {
    ok: true,
    json: async () => ({ candidates: [{ content: { parts: [{ text: jsonText }] } }] }),
  };
}

function pacificDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

describe('Gemini category list in the extraction prompt', () => {
  const ingestion = require('../src/services/rfqIngestionService');
  const { CATEGORY_TAXONOMY_FIXTURE: taxonomy } = require('./fixtures/categoryTaxonomy');

  test('lists only taxonomy names in system_instruction and asks the model to copy the category exactly', () => {
    ingestion.primeTaxonomyIndex(taxonomy);
    const body = gemini.buildRequestBody({ documentText: 'Category: Civil Works' });
    const prompt = body.system_instruction.parts[0].text;
    expect(prompt).toContain('Major categories:');
    expect(prompt).toContain('Civil Works');
    expect(prompt).toContain('Cement Bulkers');
    expect(prompt).toContain('copied exactly from the CATEGORY LIST');
    expect(prompt).toContain('"minorCategory" extraction is MANDATORY');
    expect(body.generationConfig.response_mime_type).toBe('application/json');
    expect(body.generationConfig.response_schema).toBeUndefined();
  });

  test('omits the category block when the master holds no names', () => {
    ingestion.resetTaxonomyIndex();
    const body = gemini.buildRequestBody({ documentText: 'x' });
    expect(body.system_instruction.parts[0].text).not.toContain('Major categories:');
    ingestion.primeTaxonomyIndex(taxonomy);
  });
});

describe('Gemini document extraction service', () => {
  const originalKey = GEMINI_CONFIG.API_KEY;
  const originalFetch = global.fetch;
  const originalModels = [...GEMINI_CONFIG.MODELS];
  const originalMaxKeyAttempts = GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL;
  const originalResetTtl = GEMINI_CONFIG.MODEL_RESET_TTL_MS;

  afterEach(() => {
    GEMINI_CONFIG.API_KEY = originalKey;
    GEMINI_CONFIG.MODELS = [...originalModels];
    GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL = originalMaxKeyAttempts;
    GEMINI_CONFIG.MODEL_RESET_TTL_MS = originalResetTtl;
    global.fetch = originalFetch;
    gemini.resetActiveModelIndex();
    gemini.setActiveKeyIndex(0);
    jest.restoreAllMocks();
  });

  // ── Response parsing ───────────────────────────────────────────────────────
  describe('parseExtractionJson', () => {
    test('parses a bare JSON object', () => {
      expect(gemini.parseExtractionJson('{"items":[]}')).toEqual({ items: [] });
    });

    // Models add a markdown fence despite being told not to.
    test('unwraps a ```json fenced block', () => {
      expect(gemini.parseExtractionJson('```json\n{"items":[{"itemDescription":"Pump"}]}\n```')).toEqual({
        items: [{ itemDescription: 'Pump' }],
      });
    });

    test('isolates the object when the model adds prose around it', () => {
      expect(gemini.parseExtractionJson('Here you go:\n{"items":[]}\nHope that helps.')).toEqual({ items: [] });
    });

    // A trailing comma before a closing ] or } is the single most common defect
    // in model JSON; the repair pass salvages it without inventing any values.
    test('repairs a trailing comma before a closing bracket', () => {
      expect(gemini.parseExtractionJson('{"items":[{"itemDescription":"Pump"},]}')).toEqual({
        items: [{ itemDescription: 'Pump' }],
      });
    });

    test('repairs a trailing comma before a closing brace', () => {
      expect(gemini.parseExtractionJson('{"documentTitle":"X","items":[],}')).toEqual({
        documentTitle: 'X',
        items: [],
      });
    });

    test('still returns null when the repair pass cannot fix the JSON', () => {
      expect(gemini.parseExtractionJson('{"items":[{"a": }]}')).toBeNull();
    });

    test.each(['', '   ', 'no json here', '{ broken', 'null', '{ invalid json syntax }'])('returns null for %p', (input) => {
      expect(gemini.parseExtractionJson(input)).toBeNull();
    });
  });

  describe('extractResponseText', () => {
    test('joins every text part in order', () => {
      const payload = { candidates: [{ content: { parts: [{ text: '{"it' }, { text: 'ems":[]}' }] } }] };
      expect(gemini.extractResponseText(payload)).toBe('{"items":[]}');
    });

    test.each([{}, { candidates: [] }, { candidates: [{ content: {} }] }])(
      'returns an empty string for the malformed payload %p',
      (payload) => {
        expect(gemini.extractResponseText(payload)).toBe('');
      }
    );

    test('ignores non-text parts such as inline data echoes', () => {
      const payload = { candidates: [{ content: { parts: [{ inline_data: {} }, { text: 'ok' }] } }] };
      expect(gemini.extractResponseText(payload)).toBe('ok');
    });
  });

  describe('toRawLineItems', () => {
    test('maps the model shape onto ingestion rows', () => {
      const rows = gemini.toRawLineItems({
        items: [
          {
            itemDescription: '  Centrifugal Pump 500 GPM  ',
            quantity: 12,
            unit: 'Units',
            specification: 'SS316 impeller',
            category: 'Pumps',
            targetDate: '2026-09-15',
          },
        ],
      });
      expect(rows).toEqual([
        {
          itemName: 'Centrifugal Pump 500 GPM',
          quantity: 12,
          unit: 'Units',
          technicalSpecs: 'SS316 impeller',
          category: 'Pumps',
          targetDate: '2026-09-15',
          unitPrice: null,
          totalPrice: null,
        },
      ]);
    });

    test('carries stated prices through, stripping currency text', () => {
      const rows = gemini.toRawLineItems({
        items: [{ itemDescription: 'Gate Valve', unitPrice: 'Rs. 4,500/-', totalPrice: 108000 }],
      });
      expect(rows[0].unitPrice).toBe(4500);
      expect(rows[0].totalPrice).toBe(108000);
    });

    // A row with no description cannot be quoted against.
    test('drops rows with a missing or blank description', () => {
      const rows = gemini.toRawLineItems({
        items: [{ itemDescription: '   ' }, { quantity: 5 }, { itemDescription: 'Valve' }],
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].itemName).toBe('Valve');
    });

    // Critical: a null quantity must survive so the ingestion layer applies the
    // documented default rather than the model inventing a number.
    test('passes a null quantity through untouched', () => {
      const rows = gemini.toRawLineItems({ items: [{ itemDescription: 'Pump', quantity: null }] });
      expect(rows[0].quantity).toBeNull();
    });

    test.each([{}, { items: null }, { items: 'nope' }])('tolerates the malformed payload %p', (payload) => {
      expect(gemini.toRawLineItems(payload)).toEqual([]);
    });

    test('carries brand and location fields from item or document level', () => {
      const rowsItem = gemini.toRawLineItems({
        items: [
          {
            itemDescription: 'Dell Latitude',
            brand: 'Dell',
            deliveryCity: 'Pune',
            deliveryState: 'Maharashtra',
            deliveryPincode: '411001',
            deliveryLocation: 'Pune Hub',
          },
        ],
      });
      expect(rowsItem[0].brand).toBe('Dell');
      expect(rowsItem[0].deliveryCity).toBe('Pune');
      expect(rowsItem[0].deliveryState).toBe('Maharashtra');
      expect(rowsItem[0].deliveryPincode).toBe('411001');
      expect(rowsItem[0].deliveryLocation).toBe('Pune Hub');

      const rowsDoc = gemini.toRawLineItems({
        deliveryCity: 'Bangalore',
        deliveryState: 'Karnataka',
        deliveryPincode: '560001',
        deliveryLocation: 'Bangalore Plant',
        items: [{ itemDescription: 'HP Laptop' }],
      });
      expect(rowsDoc[0].deliveryCity).toBe('Bangalore');
      expect(rowsDoc[0].deliveryState).toBe('Karnataka');
      expect(rowsDoc[0].deliveryPincode).toBe('560001');
      expect(rowsDoc[0].deliveryLocation).toBe('Bangalore Plant');
    });

    test('unpacks compact row arrays into full line item objects', () => {
      const rows = gemini.toRawLineItems({
        deliveryCity: 'Mumbai',
        deliveryState: 'Maharashtra',
        items: [
          ['Centrifugal Pump 500 GPM', 12, 'Units', 'SS316 impeller', 145000, 1740000, 'Kirloskar', 'Pumps', '2026-11-01', 'Dock 4'],
          ['Hex Bolt M8x250', 50, 'PCS', 'Grade 8.8'],
          ['', 10, 'Nos'], // Empty description should be filtered out
          [null, 5], // Null description should be filtered out
          ['Gate Valve', '25', 'Nos', '', '5000', '125000'],
        ],
      });

      expect(rows).toHaveLength(3);
      expect(rows[0]).toEqual({
        itemName: 'Centrifugal Pump 500 GPM',
        quantity: 12,
        unit: 'Units',
        technicalSpecs: 'SS316 impeller',
        unitPrice: 145000,
        totalPrice: 1740000,
        brand: 'Kirloskar',
        category: 'Pumps',
        targetDate: '2026-11-01',
        deliveryLocation: 'Dock 4',
        deliveryCity: 'Mumbai',
        deliveryState: 'Maharashtra',
      });

      expect(rows[1]).toEqual({
        itemName: 'Hex Bolt M8x250',
        quantity: 50,
        // The model-provided unit is now normalized like every other unit
        // source, so "PCS" canonicalizes to "Pcs" instead of staying raw.
        unit: 'Pcs',
        technicalSpecs: 'Grade 8.8',
        category: '',
        targetDate: '',
        unitPrice: null,
        totalPrice: null,
        deliveryCity: 'Mumbai',
        deliveryState: 'Maharashtra',
      });

      expect(rows[2].itemName).toBe('Gate Valve');
      expect(rows[2].quantity).toBe(25);
      expect(rows[2].unitPrice).toBe(5000);
      expect(rows[2].totalPrice).toBe(125000);
    });

    test('discards a storage/clock-speed spec token echoed into "unit" instead of trusting it as a real unit of measure', () => {
      // Reproduces Issue 28: "Business Laptops" with specification
      // "Intel Core i5, 16GB" and quantity 20 previously came back with unit "GB" (read
      // from the 16GB RAM spec). Dimension tokens like "GB" are rejected and countable items
      // with quantity default to canonical "Nos" rather than empty.
      const rows = gemini.toRawLineItems({
        items: [
          // Compact array form: model put "GB" straight into the unit slot.
          ['Business Laptops', 20, 'GB', 'Intel Core i5, 16GB', 55000, 1100000],
          // Object form, same mistake via a synonym key.
          { itemDescription: 'Business Laptops', quantity: 20, uom: 'GB', specification: 'Intel Core i5, 16GB' },
          // Model left unit blank; only the spec mentions "16GB" and "2.5GHz" — neither must be inferred as the unit.
          { itemDescription: 'Business Laptops', quantity: 20, specification: 'Intel Core i5, 16GB, 2.5GHz' },
        ],
      });

      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.unit).toBe('Nos');
      }
      // A real stated unit for the same kind of item is still honored normally.
      const withRealUnit = gemini.toRawLineItems({
        items: [['Business Laptops', 20, 'Nos', 'Intel Core i5, 16GB']],
      });
      expect(withRealUnit[0].unit).toBe('Nos');
    });
  });

  describe('buildRequestBody', () => {
    test('sends document text and explicit multi-page directive in contents with compact JSON mode', () => {
      const body = gemini.buildRequestBody({ documentText: 'Pump | 12 | Units', fileName: 'boq.xlsx' });
      expect(body.generationConfig.temperature).toBe(0);
      expect(body.generationConfig.response_mime_type).toBe('application/json');
      expect(body.generationConfig.response_schema).toBeUndefined();
      const systemText = body.system_instruction.parts[0].text;
      const userText = body.contents[0].parts.map((p) => p.text || '').join('\n');
      expect(systemText).toContain('DO NOT default a missing quantity to 1');
      expect(userText).toContain('boq.xlsx');
      expect(userText).toContain('Extract EVERY SINGLE procurement line item');
      expect(userText).toContain('Pump | 12 | Units');
    });

    // A BOQ that prices everything in one description column left the technical
    // specification blank for every row, because the model had nowhere to split
    // it. The instruction redistributes text already written in the document,
    // which is why it is paired with a no-invent and no-drop rule.
    test('instructs the model to split a combined description without inventing or dropping text', () => {
      const body = gemini.buildRequestBody({ documentText: 'x' });
      const text = body.system_instruction.parts[0].text;

      expect(text).toContain('DESCRIPTION vs SPECIFICATION');
      expect(text).toContain('Never add a specification that is not stated');
      expect(text).toContain('never drop a token');
      // The identifying tokens have to stay on the item, not move to the spec.
      expect(text).toContain('IDENTIFIES the item in "itemDescription"');
    });

    test('instructs the model to carry every stated detail, but no private data, into the specification', () => {
      const text = gemini.buildRequestBody({ documentText: 'x' }).system_instruction.parts[0].text;

      expect(text).toContain('SPECIFICATION COMPLETENESS (MANDATORY)');
      expect(text).toContain('part number, MPN');
      expect(text).toContain('separate entries with " | "');
      expect(text).toContain('NEVER include in it: prices');
      expect(text).toContain("the buyer's internal data (requester or approver, email");
      expect(text).toContain('It does not change "itemDescription"');
    });

    test('attaches inline data for a PDF', () => {
      const body = gemini.buildRequestBody({ inlineData: 'BASE64', mimeType: 'application/pdf' });
      expect(body.contents[0].parts).toEqual(
        expect.arrayContaining([{ inline_data: { mime_type: 'application/pdf', data: 'BASE64' } }])
      );
    });

    test('allows missing quantity, UOM, and specification when allowMissingQuantity is true (email tier)', () => {
      const strictBody = gemini.buildRequestBody({ documentText: 'Pump | 12 | Units' });
      const emailBody = gemini.buildRequestBody({
        documentText: 'Item Description: Industrial Safety Gloves\nDelivery Location: Ahmedabad, Gujarat, 380001',
        allowMissingQuantity: true,
      });

      const strictText = strictBody.system_instruction.parts[0].text;
      const emailText = emailBody.system_instruction.parts[0].text;

      expect(strictText).toContain('Only extract items that have an explicit product description and a valid stated positive purchase quantity (> 0)');
      expect(emailText).toContain('even if quantity, unit of measure (UOM), or specification is missing');
      expect(emailText).toContain('set quantity to null (DO NOT skip the item and DO NOT default the quantity to 1)');
    });
  });

  // ── Extraction outcomes ────────────────────────────────────────────────────
  describe('extractLineItems', () => {
    test('reports NOT_CONFIGURED when no API key is set, without calling out', async () => {
      GEMINI_CONFIG.API_KEY = '';
      global.fetch = jest.fn();

      const res = await gemini.extractLineItems({ documentText: 'Pump' });

      expect(res.status).toBe(EXTRACTION_STATUS.NOT_CONFIGURED);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('reports NO_CONTENT when neither text nor inline data is supplied', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      const res = await gemini.extractLineItems({ documentText: '   ' });
      expect(res.status).toBe(EXTRACTION_STATUS.NO_CONTENT);
    });

    test('rejects an unsupported inline mime type', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      const res = await gemini.extractLineItems({ inlineData: 'AAAA', mimeType: 'application/zip' });
      expect(res.status).toBe(EXTRACTION_STATUS.UNSUPPORTED_TYPE);
    });

    test('rejects an oversized document before spending a request', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn();
      const huge = 'A'.repeat(GEMINI_CONFIG.MAX_DOCUMENT_BYTES * 2);

      const res = await gemini.extractLineItems({ inlineData: huge, mimeType: 'application/pdf' });

      expect(res.status).toBe(EXTRACTION_STATUS.DOCUMENT_TOO_LARGE);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('extracts line items on a successful call', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue(
        geminiReply(
          JSON.stringify({
            documentTitle: 'Pump Requirement',
            category: 'Engineering Spares - Mechanical',
            deliveryDate: '2026-09-15',
            estimatedBudget: '₹ 1,45,000',
            items: [{ itemDescription: 'Centrifugal Pump', quantity: 12, unit: 'Units' }],
          })
        )
      );

      const res = await gemini.extractLineItems({ documentText: 'Pump | 12', fileName: 'boq.xlsx' });

      expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(res.lineItems).toHaveLength(1);
      expect(res.documentTitle).toBe('Pump Requirement');
      expect(res.deliveryDate).toBe('2026-09-15');
      expect(res.estimatedBudget).toBe(145000);
      expect(res.model).toBe(GEMINI_CONFIG.PRIMARY_MODEL);
    });

    test('leaves the budget null when the document states no overall value', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue(geminiReply('{"items":[{"itemDescription":"Pump"}]}'));

      const res = await gemini.extractLineItems({ documentText: 'Pump' });

      expect(res.estimatedBudget).toBeNull();
    });

    test('sends the key as a header, never in the URL', async () => {
      GEMINI_CONFIG.API_KEY = 'secret-key';
      global.fetch = jest.fn().mockResolvedValue(geminiReply('{"items":[{"itemDescription":"Pump"}]}'));

      await gemini.extractLineItems({ documentText: 'Pump' });

      const [url, init] = global.fetch.mock.calls[0];
      expect(url).not.toContain('secret-key');
      expect(init.headers['x-goog-api-key']).toBe('secret-key');
    });

    test('reports NO_ITEMS_FOUND when the model finds nothing quotable', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue(geminiReply('{"items":[]}'));

      const res = await gemini.extractLineItems({ documentText: 'Dear team, thanks.' });

      expect(res.status).toBe(EXTRACTION_STATUS.NO_ITEMS_FOUND);
      expect(res.lineItems).toEqual([]);
    });

    test('falls back to the next model when the primary one errors', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'overloaded' })
        .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Valve","quantity":3}]}'));

      const res = await gemini.extractLineItems({ documentText: 'Valve | 3' });

      expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(res.model).toBe(GEMINI_CONFIG.FALLBACK_MODELS[0]);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    test('retains working fallback model after 503 error and starts with it on subsequent extraction', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      gemini.resetActiveModelIndex();

      // First request: primary model returns 503 (overloaded), fallback model succeeds
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'The model is overloaded' })
        .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Valve","quantity":3}]}'));

      const res1 = await gemini.extractLineItems({ documentText: 'Valve | 3' });
      expect(res1.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(res1.model).toBe(GEMINI_CONFIG.FALLBACK_MODELS[0]);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(gemini.getActiveModelIndex()).toBe(1);

      // Second request: starts directly with the retained fallback model, bypassing primary model
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Flange","quantity":5}]}'));

      const res2 = await gemini.extractLineItems({ documentText: 'Flange | 5' });
      expect(res2.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(res2.model).toBe(GEMINI_CONFIG.FALLBACK_MODELS[0]);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch.mock.calls[0][0]).toContain(GEMINI_CONFIG.FALLBACK_MODELS[0]);
    });

    test('resolveModelChain reflects ordered GEMINI_CONFIG.MODELS and syncs PRIMARY_MODEL and FALLBACK_MODELS', () => {
      GEMINI_CONFIG.MODELS = [
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
      ];
      const chain = gemini.resolveModelChain();
      expect(chain).toEqual([
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
      ]);
      expect(GEMINI_CONFIG.PRIMARY_MODEL).toBe('gemini-3.5-flash-lite');
      expect(GEMINI_CONFIG.FALLBACK_MODELS).toEqual([
        'gemini-3.1-flash-lite',
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
      ]);
    });

    test('GEMINI_CONFIG setters update MODELS list appropriately', () => {
      GEMINI_CONFIG.PRIMARY_MODEL = 'gemini-custom-primary';
      expect(GEMINI_CONFIG.PRIMARY_MODEL).toBe('gemini-custom-primary');
      expect(GEMINI_CONFIG.MODELS[0]).toBe('gemini-custom-primary');

      GEMINI_CONFIG.FALLBACK_MODELS = ['fb-1', 'fb-2'];
      expect(GEMINI_CONFIG.FALLBACK_MODELS).toEqual(['fb-1', 'fb-2']);

      GEMINI_CONFIG.FALLBACK_MODELS = 'fb-3,fb-4';
      expect(GEMINI_CONFIG.FALLBACK_MODELS).toEqual(['fb-3', 'fb-4']);
    });

    test('startWithFallbackModels explicitly switches active model to first fallback model', () => {
      gemini.resetActiveModelIndex();
      expect(gemini.getActiveModelIndex()).toBe(0);

      gemini.startWithFallbackModels();
      expect(gemini.getActiveModelIndex()).toBe(1);

      gemini.setActiveModelIndex(3);
      expect(gemini.getActiveModelIndex()).toBe(3);

      gemini.resetActiveModelIndex();
      expect(gemini.getActiveModelIndex()).toBe(0);
    });

    test('advances activeModelIndex when all attempts encounter 503 overload', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      gemini.resetActiveModelIndex();
      expect(gemini.getActiveModelIndex()).toBe(0);

      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: async () => '{"error":{"status":"UNAVAILABLE","message":"The model is overloaded"}}',
      });

      const res = await gemini.extractLineItems({ documentText: 'Pump | 12' });
      expect(res.status).toBe(EXTRACTION_STATUS.AI_FAILED);
      expect(res.error).toContain('503');
      // activeModelIndex advanced to next model index so next extraction starts with fallback
      expect(gemini.getActiveModelIndex()).toBe(1);
    });

    test('falls back to next model when primary hits 429 rate limit and retains working model', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      gemini.resetActiveModelIndex();
      expect(gemini.getActiveModelIndex()).toBe(0);

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Rate limit exceeded"}}',
        })
        .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Gasket","quantity":10}]}'));

      const res = await gemini.extractLineItems({ documentText: 'Gasket | 10' });
      expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(res.model).toBe(GEMINI_CONFIG.FALLBACK_MODELS[0]);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(gemini.getActiveModelIndex()).toBe(1);
    });

    test('returns QUOTA_EXCEEDED and advances activeModelIndex when all models return 429', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      gemini.resetActiveModelIndex();
      expect(gemini.getActiveModelIndex()).toBe(0);

      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}',
      });

      const res = await gemini.extractLineItems({ documentText: 'Pump | 12' });
      expect(res.status).toBe(EXTRACTION_STATUS.QUOTA_EXCEEDED);
      expect(res.error).toContain('429');
      expect(gemini.getActiveModelIndex()).toBe(1);
    });

    test('generateJson fails over on 429 and returns QUOTA_EXCEEDED if all models fail', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      gemini.resetActiveModelIndex();

      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exhausted"}}',
      });

      const res = await gemini.generateJson({ prompt: 'Categorize RFQ' });
      expect(res.status).toBe(EXTRACTION_STATUS.QUOTA_EXCEEDED);
      expect(res.error).toContain('429');
      expect(gemini.getActiveModelIndex()).toBe(1);
    });

    test('caps key retries at MAX_KEY_ATTEMPTS_PER_MODEL and fails over to next model on 429 when many keys exist', async () => {
      // 50 simulated keys
      const manyKeys = Array.from({ length: 50 }, (_, i) => `key-${i + 1}`).join(',');
      GEMINI_CONFIG.API_KEY = manyKeys;
      GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL = 3;
      gemini.resetActiveModelIndex();

      const primaryModel = GEMINI_CONFIG.PRIMARY_MODEL;
      const fallbackModel = GEMINI_CONFIG.FALLBACK_MODELS[0];

      global.fetch = jest.fn((url) => {
        if (url.includes(`/models/${primaryModel}:`)) {
          // All keys on primary model return 429 rate limit
          return Promise.resolve({
            ok: false,
            status: 429,
            text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Rate limit reached"}}',
          });
        }
        if (url.includes(`/models/${fallbackModel}:`)) {
          // Fallback model succeeds
          return Promise.resolve(geminiReply('{"items":[{"itemDescription":"Centrifugal Pump","quantity":2}]}'));
        }
        return Promise.reject(new Error('Unknown model'));
      });

      const res = await gemini.extractLineItems({ documentText: 'Centrifugal Pump | 2' });

      expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(res.model).toBe(fallbackModel);
      expect(res.lineItems).toHaveLength(1);
      // Primary model was attempted exactly MAX_KEY_ATTEMPTS_PER_MODEL (3) times, NOT 50 times!
      const primaryCalls = global.fetch.mock.calls.filter((call) => call[0].includes(`/models/${primaryModel}:`));
      expect(primaryCalls).toHaveLength(3);
      // Fallback model was then called and succeeded
      const fallbackCalls = global.fetch.mock.calls.filter((call) => call[0].includes(`/models/${fallbackModel}:`));
      expect(fallbackCalls).toHaveLength(1);
    });

    test('advances the persistent key cursor after a capped batch fails', async () => {
      GEMINI_CONFIG.API_KEY = 'key-1,key-2,key-3,key-4';
      GEMINI_CONFIG.MODELS = ['only-model'];
      GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL = 3;
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => 'rate limit exceeded',
      });

      await expect(gemini.callModel('only-model', {})).rejects.toThrow('responded 429');
      await expect(gemini.callModel('only-model', {})).rejects.toThrow('responded 429');

      expect(global.fetch.mock.calls.map(([, init]) => init.headers['x-goog-api-key'])).toEqual([
        'key-1', 'key-2', 'key-3', 'key-4', 'key-1', 'key-2',
      ]);
    });

    test('keeps retry cursors independent per model across repeated requests', async () => {
      GEMINI_CONFIG.API_KEY = Array.from({ length: 12 }, (_, i) => `key-${i + 1}`).join(',');
      GEMINI_CONFIG.MODELS = ['model-a', 'model-b'];
      GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL = 3;
      global.fetch = jest.fn((url, init) => {
        if (url.includes('model-a') && init.headers['x-goog-api-key'] === 'key-4') {
          return Promise.resolve(geminiReply('{"items":[{"itemDescription":"Pump"}]}'));
        }
        return Promise.resolve({
          ok: false,
          status: 429,
          text: async () => 'quota exceeded',
        });
      });

      const failedRequest = await gemini.extractLineItems({ documentText: 'Pump | 1' });
      expect(failedRequest.status).toBe(EXTRACTION_STATUS.QUOTA_EXCEEDED);
      expect(gemini.getActiveModelIndex()).toBe(1);

      const recoveredRequest = await gemini.extractLineItems({ documentText: 'Pump | 1' });

      expect(recoveredRequest.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(recoveredRequest.model).toBe('model-a');
      expect(global.fetch.mock.calls.some(([url, init]) =>
        url.includes('model-a') && init.headers['x-goog-api-key'] === 'key-4'
      )).toBe(true);
    });

    test('resets every model key cursor when quota recovery starts', async () => {
      GEMINI_CONFIG.API_KEY = 'key-1,key-2';
      GEMINI_CONFIG.MODELS = ['model-a', 'model-b'];
      GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL = 1;
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => 'quota exceeded',
      });

      await expect(gemini.callModel('model-a', {})).rejects.toThrow('responded 429');
      await expect(gemini.callModel('model-b', {})).rejects.toThrow('responded 429');
      gemini.setLastResetDate('2026-10-01');
      expect(gemini.checkDailyModelReset()).toBe(true);

      global.fetch = jest.fn().mockResolvedValue(geminiReply('{"items":[]}'));
      await gemini.callModel('model-a', {});
      await gemini.callModel('model-b', {});

      expect(global.fetch.mock.calls.map(([, init]) => init.headers['x-goog-api-key'])).toEqual([
        'key-1',
        'key-1',
      ]);
    });

    describe('checkDailyModelReset and automatic recovery', () => {
      test('automatically restores activeModelIndex and activeKeyIndex to 0 when date advances to a new day', () => {
        gemini.setActiveModelIndex(2);
        gemini.setActiveKeyIndex(4);
        expect(gemini.getActiveModelIndex()).toBe(2);
        expect(gemini.getActiveKeyIndex()).toBe(4);

        // Simulate yesterday's date
        gemini.setLastResetDate('2026-10-01');

        // Calling checkDailyModelReset (or getActiveModelIndex) detects the new calendar day
        const didReset = gemini.checkDailyModelReset();
        expect(didReset).toBe(true);
        expect(gemini.getActiveModelIndex()).toBe(0);
        expect(gemini.getActiveKeyIndex()).toBe(0);
      });

      test('does not reset if date has not changed and TTL has not expired', () => {
        gemini.resetActiveModelIndex();
        gemini.setActiveModelIndex(1);
        const today = pacificDate();
        gemini.setLastResetDate(today);

        const didReset = gemini.checkDailyModelReset();
        expect(didReset).toBe(false);
        expect(gemini.getActiveModelIndex()).toBe(1);
      });

      test('automatically restores activeModelIndex when TTL expires even on same day', () => {
        const originalTtl = GEMINI_CONFIG.MODEL_RESET_TTL_MS;
        try {
          GEMINI_CONFIG.MODEL_RESET_TTL_MS = 60000; // 1 minute
          gemini.resetActiveModelIndex();
          gemini.setActiveModelIndex(2);
          const today = pacificDate();
          gemini.setLastResetDate(today);

          // Failover happened 2 minutes ago (exceeding 1 minute TTL)
          gemini.setLastFailoverTimestamp(Date.now() - 120000);

          const didReset = gemini.checkDailyModelReset();
          expect(didReset).toBe(true);
          expect(gemini.getActiveModelIndex()).toBe(0);
        } finally {
          GEMINI_CONFIG.MODEL_RESET_TTL_MS = originalTtl;
        }
      });

      test('resets on the Pacific quota date boundary, not UTC midnight', () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-10-17T00:30:00.000Z'));
        try {
          gemini.resetActiveModelIndex();
          gemini.setActiveModelIndex(2);
          gemini.setActiveKeyIndex(4);
          gemini.setLastResetDate('2026-10-16');

          expect(gemini.checkDailyModelReset()).toBe(false);
          expect(gemini.getActiveModelIndex()).toBe(2);

          jest.setSystemTime(new Date('2026-10-17T07:30:00.000Z'));
          expect(gemini.checkDailyModelReset()).toBe(true);
          expect(gemini.getActiveModelIndex()).toBe(0);
          expect(gemini.getActiveKeyIndex()).toBe(0);
        } finally {
          jest.useRealTimers();
        }
      });
    });

    test.each(['extractLineItems', 'generateJson'])(
      '%s keeps the model traversal snapshot when another request updates the active model',
      async (method) => {
        GEMINI_CONFIG.API_KEY = 'test-key';
        GEMINI_CONFIG.MODELS = ['model-a', 'model-b', 'model-c'];
        gemini.resetActiveModelIndex();

        let resolveFirstAttempt;
        global.fetch = jest.fn((url) => {
          if (url.includes('model-a')) {
            return new Promise((resolve) => {
              resolveFirstAttempt = resolve;
            });
          }
          return Promise.resolve(geminiReply('{"items":[{"itemDescription":"Pump"}]}'));
        });

        const pending = method === 'extractLineItems'
          ? gemini.extractLineItems({ documentText: 'Pump | 1' })
          : gemini.generateJson({ prompt: 'Summarise this' });
        await Promise.resolve();
        gemini.setActiveModelIndex(1);
        resolveFirstAttempt({ ok: false, status: 503, text: async () => 'unavailable' });

        const result = await pending;

        expect(result.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(global.fetch.mock.calls[1][0]).toContain('model-b');
      }
    );

    test.each(['extractLineItems', 'generateJson'])(
      '%s does not overwrite a concurrent model selection after a late failure',
      async (method) => {
        const originalBudget = GEMINI_CONFIG.TOTAL_BUDGET_MS;
        const originalMinAttempt = GEMINI_CONFIG.MIN_ATTEMPT_MS;
        GEMINI_CONFIG.API_KEY = 'test-key';
        GEMINI_CONFIG.MODELS = ['model-a', 'model-b'];
        GEMINI_CONFIG.TOTAL_BUDGET_MS = 10;
        GEMINI_CONFIG.MIN_ATTEMPT_MS = 5;
        gemini.resetActiveModelIndex();

        let now = 100000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        let resolveFirstAttempt;
        global.fetch = jest.fn(() => new Promise((resolve) => {
          resolveFirstAttempt = resolve;
        }));

        try {
          const pending = method === 'extractLineItems'
            ? gemini.extractLineItems({ documentText: 'Pump | 1' })
            : gemini.generateJson({ prompt: 'Summarise this' });
          await Promise.resolve();

          gemini.setActiveModelIndex(1);
          now += GEMINI_CONFIG.TOTAL_BUDGET_MS;
          resolveFirstAttempt({ ok: false, status: 503, text: async () => 'unavailable' });

          const result = await pending;

          expect(result.status).toBe(EXTRACTION_STATUS.AI_FAILED);
          expect(global.fetch).toHaveBeenCalledTimes(1);
          expect(gemini.getActiveModelIndex()).toBe(1);
        } finally {
          GEMINI_CONFIG.TOTAL_BUDGET_MS = originalBudget;
          GEMINI_CONFIG.MIN_ATTEMPT_MS = originalMinAttempt;
        }
      }
    );

    test.each(['extractLineItems', 'generateJson'])(
      '%s does not extend the fallback cooldown after a same-model success',
      async (method) => {
        GEMINI_CONFIG.API_KEY = 'test-key';
        GEMINI_CONFIG.MODEL_RESET_TTL_MS = 60000;
        GEMINI_CONFIG.MODELS = ['model-a', 'model-b'];
        let now = 100000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        gemini.resetActiveModelIndex();
        gemini.setActiveModelIndex(1);
        gemini.setLastFailoverTimestamp(now);
        global.fetch = jest.fn().mockResolvedValue(
          geminiReply('{"items":[{"itemDescription":"Pump"}]}')
        );

        now += 30000;
        const result = method === 'extractLineItems'
          ? await gemini.extractLineItems({ documentText: 'Pump | 1' })
          : await gemini.generateJson({ prompt: 'Summarise this' });

        expect(result.status).toBe(EXTRACTION_STATUS.SUCCESS);
        now += 31000;
        expect(gemini.getActiveModelIndex()).toBe(0);
      }
    );

    test('reports AI_FAILED once every model has been tried', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockRejectedValue(new Error('network down'));

      const res = await gemini.extractLineItems({ documentText: 'Pump' });

      expect(res.status).toBe(EXTRACTION_STATUS.AI_FAILED);
      expect(res.error).toContain('network down');
      expect(global.fetch).toHaveBeenCalledTimes(gemini.resolveModelChain().length);
    });

    test('reports QUOTA_EXCEEDED when every model is rate limited', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}',
      });

      const res = await gemini.extractLineItems({ documentText: 'Pump | 12' });

      expect(res.status).toBe(EXTRACTION_STATUS.QUOTA_EXCEEDED);
      expect(global.fetch).toHaveBeenCalledTimes(gemini.resolveModelChain().length);
    });

    // A model that never responds must not hang the operation beyond its shared deadline.
    test('aborts a model when the shared operation budget expires', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn((_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            reject(error);
          });
        })
      );

      const originalBudget = GEMINI_CONFIG.TOTAL_BUDGET_MS;
      const originalMin = GEMINI_CONFIG.MIN_ATTEMPT_MS;
      GEMINI_CONFIG.TOTAL_BUDGET_MS = 5;
      GEMINI_CONFIG.MIN_ATTEMPT_MS = 1;
      try {
        const res = await gemini.extractLineItems({ documentText: 'Pump' });
        expect(res.status).toBe(EXTRACTION_STATUS.AI_FAILED);
        expect(res.error).toContain('shared extraction time budget');
      } finally {
        GEMINI_CONFIG.TOTAL_BUDGET_MS = originalBudget;
        GEMINI_CONFIG.MIN_ATTEMPT_MS = originalMin;
      }
    });

    test('does not apply a per-model timeout while the shared budget remains', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      const originalModels = [...GEMINI_CONFIG.MODELS];
      const originalBudget = GEMINI_CONFIG.TOTAL_BUDGET_MS;
      const originalMin = GEMINI_CONFIG.MIN_ATTEMPT_MS;
      const originalTimeout = GEMINI_CONFIG.REQUEST_TIMEOUT_MS;
      GEMINI_CONFIG.MODELS = ['model-a'];
      GEMINI_CONFIG.TOTAL_BUDGET_MS = 2000;
      GEMINI_CONFIG.MIN_ATTEMPT_MS = 1;
      GEMINI_CONFIG.REQUEST_TIMEOUT_MS = 1;
      global.fetch = jest.fn().mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(geminiReply('{"items":[{"itemDescription":"Pump"}]}')), 10))
      );

      try {
        const res = await gemini.extractLineItems({ documentText: 'Pump' });
        expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(global.fetch).toHaveBeenCalledTimes(1);
      } finally {
        GEMINI_CONFIG.MODELS = originalModels;
        GEMINI_CONFIG.TOTAL_BUDGET_MS = originalBudget;
        GEMINI_CONFIG.MIN_ATTEMPT_MS = originalMin;
        GEMINI_CONFIG.REQUEST_TIMEOUT_MS = originalTimeout;
      }
    });

    // The chain is walked inside a browser request, so it has to answer while a
    // client is still listening rather than running timeout x models.
    test('stops before the first model when the time budget is already spent', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn();

      const originalBudget = GEMINI_CONFIG.TOTAL_BUDGET_MS;
      GEMINI_CONFIG.TOTAL_BUDGET_MS = 0;
      try {
        const res = await gemini.extractLineItems({ documentText: 'Pump' });

        expect(res.status).toBe(EXTRACTION_STATUS.AI_FAILED);
        expect(res.error).toContain('time budget exhausted');
        // No request is started that could not have finished.
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        GEMINI_CONFIG.TOTAL_BUDGET_MS = originalBudget;
      }
    });

    test('caps a single attempt at the budget still remaining', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            if (init?.signal?.aborted) {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              return reject(err);
            }
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
      );

      const originalBudget = GEMINI_CONFIG.TOTAL_BUDGET_MS;
      const originalMin = GEMINI_CONFIG.MIN_ATTEMPT_MS;
      const originalTimeout = GEMINI_CONFIG.REQUEST_TIMEOUT_MS;
      // Per-attempt timeout far exceeds the budget, so the budget must win.
      GEMINI_CONFIG.TOTAL_BUDGET_MS = 20;
      GEMINI_CONFIG.MIN_ATTEMPT_MS = 1;
      GEMINI_CONFIG.REQUEST_TIMEOUT_MS = 60000;
      try {
        const startedAt = Date.now();
        const res = await gemini.extractLineItems({ documentText: 'Pump' });

        expect(res.status).toBe(EXTRACTION_STATUS.AI_FAILED);
        // Would sit for 60s per model without the cap.
        expect(Date.now() - startedAt).toBeLessThan(10000);
      } finally {
        GEMINI_CONFIG.TOTAL_BUDGET_MS = originalBudget;
        GEMINI_CONFIG.MIN_ATTEMPT_MS = originalMin;
        GEMINI_CONFIG.REQUEST_TIMEOUT_MS = originalTimeout;
      }
    });

    test('treats an unparseable reply as a model failure', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue(geminiReply('I could not read that document.'));

      const res = await gemini.extractLineItems({ documentText: 'Pump' });

      expect(res.status).toBe(EXTRACTION_STATUS.AI_FAILED);
    });

    describe('callModel and multi-key support', () => {
      test('throws error when no API key is configured', async () => {
        GEMINI_CONFIG.API_KEY = '';
        await expect(gemini.callModel('gemini-1.5-flash', {})).rejects.toThrow('No Gemini API key available');
      });

      test('fails over to next API key when first key returns error response', async () => {
        GEMINI_CONFIG.API_KEY = 'key-primary, key-backup';
        global.fetch = jest
          .fn()
          .mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'Quota exceeded' })
          .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Valve"}]}'));

        const parsed = await gemini.callModel('gemini-1.5-flash', {});
        expect(parsed).toEqual({ items: [{ itemDescription: 'Valve' }] });
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(global.fetch.mock.calls[0][1].headers['x-goog-api-key']).toBe('key-primary');
        expect(global.fetch.mock.calls[1][1].headers['x-goog-api-key']).toBe('key-backup');
      });

      test('fails over to next key on network error and throws if all fail', async () => {
        GEMINI_CONFIG.API_KEY = 'key-primary, key-backup';
        global.fetch = jest
          .fn()
          .mockRejectedValueOnce(new Error('Network drop on primary'))
          .mockRejectedValueOnce(new Error('Network drop on backup'));

        await expect(gemini.callModel('gemini-1.5-flash', {})).rejects.toThrow('Network drop on backup');
        expect(global.fetch).toHaveBeenCalledTimes(2);
      });

      test('immediately throws without retry on AbortError', async () => {
        GEMINI_CONFIG.API_KEY = 'key-primary, key-backup';
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        global.fetch = jest.fn().mockRejectedValue(abortErr);

        await expect(gemini.callModel('gemini-1.5-flash', {})).rejects.toThrow('The operation was aborted');
        expect(global.fetch).toHaveBeenCalledTimes(1);
      });

      test('rotates cyclically through multiple keys and retains working key', async () => {
        GEMINI_CONFIG.API_KEY = 'key-1, key-2, key-3';
        gemini.setActiveKeyIndex(0);
        expect(gemini.getActiveKeyIndex()).toBe(0);

        // First call: key-1 fails (401), key-2 succeeds
        global.fetch = jest
          .fn()
          .mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Unauthorized' })
          .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Gasket"}]}'));

        const parsed1 = await gemini.callModel('gemini-1.5-flash', {});
        expect(parsed1).toEqual({ items: [{ itemDescription: 'Gasket' }] });
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(global.fetch.mock.calls[0][1].headers['x-goog-api-key']).toBe('key-1');
        expect(global.fetch.mock.calls[1][1].headers['x-goog-api-key']).toBe('key-2');
        expect(gemini.getActiveKeyIndex()).toBe(1);

        // Next call starts directly with the retained working key (key-2)
        global.fetch = jest
          .fn()
          .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Bolt"}]}'));

        const parsed2 = await gemini.callModel('gemini-1.5-flash', {});
        expect(parsed2).toEqual({ items: [{ itemDescription: 'Bolt' }] });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(global.fetch.mock.calls[0][1].headers['x-goog-api-key']).toBe('key-2');

        // When starting from key-3 (index 2), if key-3 fails, it cyclically loops back to key-1 (index 0)
        gemini.setActiveKeyIndex(2);
        global.fetch = jest
          .fn()
          .mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'Rate limit' })
          .mockResolvedValueOnce(geminiReply('{"items":[{"itemDescription":"Nut"}]}'));

        const parsed3 = await gemini.callModel('gemini-1.5-flash', {});
        expect(parsed3).toEqual({ items: [{ itemDescription: 'Nut' }] });
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(global.fetch.mock.calls[0][1].headers['x-goog-api-key']).toBe('key-3');
        expect(global.fetch.mock.calls[1][1].headers['x-goog-api-key']).toBe('key-1');
        expect(gemini.getActiveKeyIndex()).toBe(0);
      });
    });

    describe('resolveApiKeys and isConfigured', () => {
      test('resolveApiKeys returns empty array when API_KEY is empty or whitespace', () => {
        GEMINI_CONFIG.API_KEY = '';
        expect(gemini.resolveApiKeys()).toEqual([]);
        GEMINI_CONFIG.API_KEY = '   ';
        expect(gemini.resolveApiKeys()).toEqual([]);
      });

      test('resolveApiKeys parses single and multiple comma-separated keys with trimming', () => {
        GEMINI_CONFIG.API_KEY = 'key-one';
        expect(gemini.resolveApiKeys()).toEqual(['key-one']);

        GEMINI_CONFIG.API_KEY = ' key1 , key2,  key3  ';
        expect(gemini.resolveApiKeys()).toEqual(['key1', 'key2', 'key3']);
      });

      test('resolveApiKeys deduplicates repeated keys from API_KEY', () => {
        GEMINI_CONFIG.API_KEY = 'key-one, key-two, key-one, key-three';
        expect(gemini.resolveApiKeys()).toEqual(['key-one', 'key-two', 'key-three']);
      });

      test('isConfigured returns true when at least one key is present', () => {
        GEMINI_CONFIG.API_KEY = ' key1 ';
        expect(gemini.isConfigured()).toBe(true);
        GEMINI_CONFIG.API_KEY = '   ';
        expect(gemini.isConfigured()).toBe(false);
      });
    });

    describe('round-robin key rotation across incoming requests', () => {
      test('getNextRoundRobinKeyIndex cycles sequentially through keys and wraps around', () => {
        GEMINI_CONFIG.API_KEY = 'key-A, key-B, key-C';
        gemini.resetRoundRobinKeyIndex();

        expect(gemini.getNextRoundRobinKeyIndex()).toBe(0);
        expect(gemini.getNextRoundRobinKeyIndex()).toBe(1);
        expect(gemini.getNextRoundRobinKeyIndex()).toBe(2);
        expect(gemini.getNextRoundRobinKeyIndex()).toBe(0);
        expect(gemini.getNextRoundRobinKeyIndex()).toBe(1);
      });

      test('setRoundRobinKeyIndex and resetRoundRobinKeyIndex set and reset key index properly', () => {
        GEMINI_CONFIG.API_KEY = 'key-A, key-B, key-C';
        gemini.setRoundRobinKeyIndex(2);
        expect(gemini.getRoundRobinKeyIndex()).toBe(2);

        gemini.resetRoundRobinKeyIndex();
        expect(gemini.getRoundRobinKeyIndex()).toBe(0);
      });

      test('getNextRoundRobinKeyIndex returns 0 when no keys are configured', () => {
        GEMINI_CONFIG.API_KEY = '';
        gemini.resetRoundRobinKeyIndex();

        expect(gemini.getNextRoundRobinKeyIndex()).toBe(0);
        expect(gemini.getRoundRobinKeyIndex()).toBe(0);
      });

      test('incoming extractLineItems requests sequentially cycle through multiple keys via round-robin', async () => {
        GEMINI_CONFIG.API_KEY = 'key-alpha, key-beta, key-gamma';
        GEMINI_CONFIG.MODELS = ['test-model'];
        gemini.resetRoundRobinKeyIndex();

        const usedKeys = [];
        global.fetch = jest.fn((url, init) => {
          usedKeys.push(init.headers['x-goog-api-key']);
          return Promise.resolve(geminiReply('{"items":[{"itemDescription":"Item","quantity":1}]}'));
        });

        // Request 1 -> should use key-alpha (index 0)
        const res1 = await gemini.extractLineItems({ documentText: 'Item | 1' });
        expect(res1.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(usedKeys[0]).toBe('key-alpha');

        // Request 2 -> should use key-beta (index 1)
        const res2 = await gemini.extractLineItems({ documentText: 'Item | 1' });
        expect(res2.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(usedKeys[1]).toBe('key-beta');

        // Request 3 -> should use key-gamma (index 2)
        const res3 = await gemini.extractLineItems({ documentText: 'Item | 1' });
        expect(res3.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(usedKeys[2]).toBe('key-gamma');

        // Request 4 -> should wrap around to key-alpha (index 0)
        const res4 = await gemini.extractLineItems({ documentText: 'Item | 1' });
        expect(res4.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(usedKeys[3]).toBe('key-alpha');
      });

      test('incoming generateJson requests sequentially cycle through multiple keys via round-robin', async () => {
        GEMINI_CONFIG.API_KEY = 'key-x, key-y';
        GEMINI_CONFIG.MODELS = ['test-model'];
        gemini.resetRoundRobinKeyIndex();

        const usedKeys = [];
        global.fetch = jest.fn((url, init) => {
          usedKeys.push(init.headers['x-goog-api-key']);
          return Promise.resolve(geminiReply('{"status":"OK"}'));
        });

        await gemini.generateJson({ prompt: 'test 1' });
        expect(usedKeys[0]).toBe('key-x');

        await gemini.generateJson({ prompt: 'test 2' });
        expect(usedKeys[1]).toBe('key-y');

        await gemini.generateJson({ prompt: 'test 3' });
        expect(usedKeys[2]).toBe('key-x');
      });

      test('failover within a round-robin request tries subsequent keys and next request continues round-robin sequence', async () => {
        GEMINI_CONFIG.API_KEY = 'key-1, key-2, key-3';
        GEMINI_CONFIG.MODELS = ['test-model'];
        gemini.resetRoundRobinKeyIndex();

        const callKeys = [];
        global.fetch = jest.fn((url, init) => {
          const key = init.headers['x-goog-api-key'];
          callKeys.push(key);
          if (key === 'key-2') {
            return Promise.resolve({ ok: false, status: 429, text: async () => 'Rate limit exceeded' });
          }
          return Promise.resolve(geminiReply('{"items":[{"itemDescription":"Valve","quantity":1}]}'));
        });

        // Request 1: starts at index 0 -> key-1 (succeeds)
        await gemini.extractLineItems({ documentText: 'Valve | 1' });
        expect(callKeys).toEqual(['key-1']);

        // Request 2: starts at index 1 -> key-2 (fails 429) -> cascades to key-3 (succeeds)
        await gemini.extractLineItems({ documentText: 'Valve | 1' });
        expect(callKeys).toEqual(['key-1', 'key-2', 'key-3']);

        // Request 3: starts at index 2 -> key-3 (succeeds)
        await gemini.extractLineItems({ documentText: 'Valve | 1' });
        expect(callKeys).toEqual(['key-1', 'key-2', 'key-3', 'key-3']);
      });
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
describe('POST /api/rfqs/extract', () => {
  const originalKey = GEMINI_CONFIG.API_KEY;
  const originalFetch = global.fetch;

  afterEach(() => {
    GEMINI_CONFIG.API_KEY = originalKey;
    global.fetch = originalFetch;
  });

  test('requires authentication', async () => {
    const res = await request(app).post('/api/rfqs/extract').send({ fileName: 'boq.xlsx' });
    expect(res.statusCode).toBe(401);
  });

  test('rejects a payload with no file name', async () => {
    const res = await request(app).post('/api/rfqs/extract').set(authHeader('buyer')).send({});
    expect(res.statusCode).toBe(400);
    expect(res.body.fieldErrors.fileName).toBeDefined();
  });

  test('classifies extracted rows into a review-ready draft', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(
      geminiReply(
        JSON.stringify({
          documentTitle: 'Q3 Mechanical Spares',
          items: [
            { itemDescription: 'Centrifugal Water Pump 500 GPM', quantity: 12, unit: 'Units' },
            { itemDescription: 'Flanged Gate Valve 4 inch', quantity: 24, unit: 'Units' },
          ],
        })
      )
    );

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12 | Units\nValve | 24 | Units' });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.title).toBe('Q3 Mechanical Spares');
    expect(res.body.data.extractedEntities).toHaveLength(2);
    // The shared taxonomy classifier runs on AI output too.
    expect(res.body.data.extractedEntities[0].minorCategory).toBe('Pumps & Accessories');
    expect(res.body.extraction.model).toBe(GEMINI_CONFIG.PRIMARY_MODEL);
  });

  test('returns the overall value stated on the document as the budget', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(
      geminiReply(
        JSON.stringify({
          estimatedBudget: 890000,
          // Line totals are ignored once the document states a grand total.
          items: [{ itemDescription: 'Centrifugal Pump', quantity: 2, totalPrice: 1000 }],
        })
      )
    );

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 2' });

    expect(res.statusCode).toBe(200);
    expect(res.body.data.estimatedBudget).toBe(890000);
  });

  test('sums the priced line items when no overall total is stated', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(
      geminiReply(
        JSON.stringify({
          items: [
            { itemDescription: 'Centrifugal Pump', quantity: 12, totalPrice: 240000 },
            // Priced per unit only, so the line value is rate x quantity.
            { itemDescription: 'Flanged Gate Valve', quantity: 24, unitPrice: 4500 },
            // Unpriced: contributes nothing rather than dragging the total down.
            { itemDescription: 'Gasket Set', quantity: 10 },
          ],
        })
      )
    );

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'rows' });

    expect(res.statusCode).toBe(200);
    expect(res.body.data.estimatedBudget).toBe(240000 + 4500 * 24);
  });

  test('reports a null budget when the document carries no pricing at all', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest
      .fn()
      .mockResolvedValue(geminiReply('{"items":[{"itemDescription":"Centrifugal Pump","quantity":12}]}'));

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12' });

    expect(res.statusCode).toBe(200);
    expect(res.body.data.estimatedBudget).toBeNull();
  });

  // The wizard relies on `reason` to decide which message to show the buyer.
  test('returns 422 with NOT_CONFIGURED when no API key is present', async () => {
    GEMINI_CONFIG.API_KEY = '';

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12' });

    expect(res.statusCode).toBe(422);
    expect(res.body.reason).toBe(EXTRACTION_STATUS.NOT_CONFIGURED);
    expect(res.body.error).toBe(EXTRACTION_REASON_MESSAGES.NOT_CONFIGURED);
  });

  test('returns 422 with NO_ITEMS_FOUND when the document has no line items', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(geminiReply('{"items":[]}'));

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'note.pdf', documentText: 'Dear team, please find attached.' });

    expect(res.statusCode).toBe(422);
    expect(res.body.reason).toBe(EXTRACTION_STATUS.NO_ITEMS_FOUND);
    expect(res.body.error).toContain('manually');
  });

  test('returns 422 with AI_FAILED when every model errors', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12' });

    expect(res.statusCode).toBe(422);
    expect(res.body.reason).toBe(EXTRACTION_STATUS.AI_FAILED);
  });

  test('returns actionable quota guidance when Gemini rate limits every model', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}',
    });

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 12' });

    expect(res.statusCode).toBe(422);
    expect(res.body.reason).toBe(EXTRACTION_STATUS.QUOTA_EXCEEDED);
    expect(res.body.error).toMatch(/quota or rate limit/i);
  });

  // Defends the contract between extraction and classification: if the taxonomy
  // layer ever rejects every row the model returned, the endpoint must still tell
  // the buyer to key them rather than returning an empty success.
  test('returns 422 when classification accepts none of the extracted rows', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(geminiReply('{"items":[{"itemDescription":"Pump","quantity":1}]}'));
    const ingestion = require('../src/services/rfqIngestionService');
    const spy = jest.spyOn(ingestion, 'buildRFQDraft').mockReturnValue({
      draft: { extractedEntities: [] },
      classification: { totalExtracted: 1, accepted: 0, duplicatesRemoved: 0, needsReview: 0, autoClassified: 0 },
    });

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 1' });

    expect(res.statusCode).toBe(422);
    expect(res.body.reason).toBe(EXTRACTION_STATUS.NO_ITEMS_FOUND);
    spy.mockRestore();
  });

  // An unrecognised status must still produce a usable message.
  test('falls back to the generic message for an unknown extraction status', async () => {
    const spy = jest.spyOn(gemini, 'extractLineItems').mockResolvedValue({
      status: 'SOMETHING_NEW',
      lineItems: [],
      model: null,
      documentTitle: null,
      category: null,
      deliveryDate: null,
      error: null,
    });

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump' });

    expect(res.statusCode).toBe(422);
    expect(res.body.error).toBe(EXTRACTION_REASON_MESSAGES.AI_FAILED);
    spy.mockRestore();
  });

  test('surfaces an unexpected service fault through the error handler', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    const spy = jest.spyOn(gemini, 'extractLineItems').mockRejectedValue(new Error('boom'));

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'Pump' });

    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    spy.mockRestore();
  });

  // Every AI-extracted row still lands on a real taxonomy value, so an item the
  // classifier cannot place is flagged for review rather than silently accepted.
  test('flags unclassifiable extracted rows for review', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest
      .fn()
      .mockResolvedValue(geminiReply('{"items":[{"itemDescription":"Assorted unnamed widget","quantity":2}]}'));

    const res = await request(app)
      .post('/api/rfqs/extract')
      .set(authHeader('buyer'))
      .send({ fileName: 'BOQ.xlsx', documentText: 'widget | 2' });

    expect(res.statusCode).toBe(200);
    expect(res.body.classification.needsReview).toBe(1);
  });

  // A buyer uploading their own .eml/.msg goes through emailIngestionService's
  // real MIME parsing first, then the same Gemini extraction/classification as
  // every other document — see rfqController.extractRFQFromDocument.
  describe('uploading a raw .eml/.msg', () => {
    test('parses the email, extracts line items, and records the sender as sourceEmail', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue(
        geminiReply(
          JSON.stringify({
            documentTitle: 'Requisition - Centrifugal Pumps for Hazira Expansion',
            items: [
              { itemDescription: 'Centrifugal Pump 150 m3/hr', quantity: 4, unit: 'Nos' },
              { itemDescription: 'Gate Valve 200mm', quantity: 12, unit: 'Nos' },
            ],
          })
        )
      );

      const res = await request(app)
        .post('/api/rfqs/extract')
        .set(authHeader('buyer'))
        .send({ fileName: 'original_msg.eml', inlineData: toBase64(PLAIN_REQUISITION_EML), mimeType: 'message/rfc822' });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.extractedEntities).toHaveLength(2);
      expect(res.body.data.sourceEmail).toBe('project.procurement@lt-heavy.com');
      // The parsed email's own text (not the raw base64) reached the extractor.
      const [, init] = global.fetch.mock.calls[0];
      expect(String(init.body)).toContain('Centrifugal Pump, 150 m3/hr, 40m head, CI casing - 4 Nos');
    });

    test('returns 422 NO_CONTENT for an email with no readable body or attachment', async () => {
      const res = await request(app)
        .post('/api/rfqs/extract')
        .set(authHeader('buyer'))
        .send({ fileName: 'empty.eml', inlineData: toBase64(EMPTY_BODY_EML), mimeType: 'message/rfc822' });

      expect(res.statusCode).toBe(422);
      expect(res.body.reason).toBe(EMAIL_INGESTION_STATUS.NO_CONTENT);
      expect(res.body.error).toBe(EXTRACTION_REASON_MESSAGES.NO_CONTENT);
    });

    test('returns 422 NO_CONTENT for a .eml upload with an empty body', async () => {
      const res = await request(app)
        .post('/api/rfqs/extract')
        .set(authHeader('buyer'))
        .send({ fileName: 'blank.eml', inlineData: '', mimeType: 'message/rfc822' });

      expect(res.statusCode).toBe(422);
      expect(res.body.reason).toBe(EMAIL_INGESTION_STATUS.NO_CONTENT);
    });

    test('returns 422 UNREADABLE when the message cannot be parsed', async () => {
      const emailIngestionService = require('../src/services/emailIngestionService');
      const spy = jest.spyOn(emailIngestionService, 'parseEmailMessage').mockRejectedValue(new Error('bad mime'));

      const res = await request(app)
        .post('/api/rfqs/extract')
        .set(authHeader('buyer'))
        .send({ fileName: 'broken.eml', inlineData: toBase64(PLAIN_REQUISITION_EML), mimeType: 'message/rfc822' });

      expect(res.statusCode).toBe(422);
      expect(res.body.reason).toBe(EMAIL_INGESTION_STATUS.UNREADABLE);
      expect(res.body.error).toBe(EXTRACTION_REASON_MESSAGES.UNREADABLE);
      spy.mockRestore();
    });

    test('returns 422 TOO_LARGE for an oversized .eml', async () => {
      const { EMAIL_INGESTION_CONFIG } = require('../src/config/constants');
      const huge = Buffer.alloc(EMAIL_INGESTION_CONFIG.MAX_BYTES + 1, 'a').toString('base64');

      const res = await request(app)
        .post('/api/rfqs/extract')
        .set(authHeader('buyer'))
        .send({ fileName: 'huge.eml', inlineData: huge, mimeType: 'message/rfc822' });

      expect(res.statusCode).toBe(422);
      expect(res.body.reason).toBe(EMAIL_INGESTION_STATUS.TOO_LARGE);
      expect(res.body.error).toBe(EXTRACTION_REASON_MESSAGES.TOO_LARGE);
    });

    test('returns 422 OUTLOOK_MSG_UNSUPPORTED for a .msg upload', async () => {
      const res = await request(app)
        .post('/api/rfqs/extract')
        .set(authHeader('buyer'))
        .send({ fileName: 'requisition.msg', inlineData: toBase64('not really rfc822'), mimeType: 'application/vnd.ms-outlook' });

      expect(res.statusCode).toBe(422);
      expect(res.body.reason).toBe(EMAIL_INGESTION_STATUS.OUTLOOK_MSG_UNSUPPORTED);
      expect(res.body.error).toBe(EXTRACTION_REASON_MESSAGES.OUTLOOK_MSG_UNSUPPORTED);
    });

    test('a non-.eml, non-.msg upload is unaffected (regression check)', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue(geminiReply('{"items":[{"itemDescription":"Pump","quantity":1}]}'));

      const res = await request(app)
        .post('/api/rfqs/extract')
        .set(authHeader('buyer'))
        .send({ fileName: 'BOQ.xlsx', documentText: 'Pump | 1' });

      expect(res.statusCode).toBe(200);
      expect(res.body.data.sourceEmail).toBeUndefined();
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// generateJson: the reusable prompt path
//
// Added so callers needing a different prompt — the RFQ summary is the first —
// share the model chain, the per-attempt timeout and the one shared deadline
// instead of each re-implementing the transport. Like extractLineItems it must
// never throw: every failure comes back as a status the caller can act on.
// ══════════════════════════════════════════════════════════════════════════════
describe('geminiService.generateJson', () => {
  const originalKey = GEMINI_CONFIG.API_KEY;
  const originalFetch = global.fetch;

  afterEach(() => {
    GEMINI_CONFIG.API_KEY = originalKey;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('returns the parsed JSON and the model that produced it', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn(async () => geminiReply('{"headline":"Two pumps","scope":"A package."}'));

    const result = await gemini.generateJson({ prompt: 'Summarise this', label: 'RFQ summary' });

    expect(result.status).toBe(EXTRACTION_STATUS.SUCCESS);
    expect(result.data).toEqual({ headline: 'Two pumps', scope: 'A package.' });
    expect(result.model).toBeTruthy();
    expect(result.error).toBeNull();
  });

  test('sends the prompt and asks for a JSON response', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    const fetchMock = jest.fn(async () => geminiReply('{"ok":true}'));
    global.fetch = fetchMock;

    await gemini.generateJson({ prompt: 'My exact prompt' });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.contents[0].parts[0].text).toBe('My exact prompt');
    expect(body.generationConfig.response_mime_type).toBe('application/json');
    // The key travels in a header, never the URL, so it stays out of logs.
    expect(fetchMock.mock.calls[0][1].headers['x-goog-api-key']).toBe('test-key');
    expect(fetchMock.mock.calls[0][0]).not.toContain('test-key');
  });

  test('reports NOT_CONFIGURED without calling out when no key is set', async () => {
    GEMINI_CONFIG.API_KEY = '';
    const fetchMock = jest.fn();
    global.fetch = fetchMock;

    const result = await gemini.generateJson({ prompt: 'Summarise this' });

    expect(result.status).toBe(EXTRACTION_STATUS.NOT_CONFIGURED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([[''], ['   '], [undefined], [null], [42]])(
    'reports NO_CONTENT for a prompt of %p',
    async (prompt) => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      const fetchMock = jest.fn();
      global.fetch = fetchMock;

      const result = await gemini.generateJson({ prompt });

      expect(result.status).toBe(EXTRACTION_STATUS.NO_CONTENT);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  test('reports NO_CONTENT when called with no input at all', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    expect((await gemini.generateJson()).status).toBe(EXTRACTION_STATUS.NO_CONTENT);
  });

  test('falls through the model chain and reports every failure', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn(async () => ({ ok: false, status: 503, text: async () => 'unavailable' }));

    const result = await gemini.generateJson({ prompt: 'Summarise this' });

    expect(result.status).toBe(EXTRACTION_STATUS.AI_FAILED);
    expect(result.data).toBeNull();
    expect(result.error).toContain('503');
  });

  test('recovers on a later model in the chain', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      return geminiReply('{"headline":"h","scope":"s"}');
    });

    const result = await gemini.generateJson({ prompt: 'Summarise this' });

    expect(result.status).toBe(EXTRACTION_STATUS.SUCCESS);
    expect(calls).toBe(2);
  });

  test('reports AI_FAILED when a model returns no parseable JSON', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    global.fetch = jest.fn(async () => geminiReply('I cannot help with that.'));

    const result = await gemini.generateJson({ prompt: 'Summarise this' });
    expect(result.status).toBe(EXTRACTION_STATUS.AI_FAILED);
  });

  // One deadline covers the whole chain, so a run of slow failures degrades into
  // a reported fallback rather than a request nobody is still waiting on.
  test('stops trying once the shared time budget is exhausted', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    const originalBudget = GEMINI_CONFIG.TOTAL_BUDGET_MS;
    GEMINI_CONFIG.TOTAL_BUDGET_MS = 0;
    try {
      const fetchMock = jest.fn();
      global.fetch = fetchMock;

      const result = await gemini.generateJson({ prompt: 'Summarise this' });

      expect(result.status).toBe(EXTRACTION_STATUS.AI_FAILED);
      expect(result.error).toContain('time budget exhausted');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      GEMINI_CONFIG.TOTAL_BUDGET_MS = originalBudget;
    }
  });

  test('callModel throws when deadline has already expired or is within minimum attempt threshold', async () => {
    GEMINI_CONFIG.API_KEY = 'test-key';
    const pastDeadline = Date.now() - 1000;
    await expect(
      gemini.callModel('gemini-3.8-flash', { contents: [] }, 0, pastDeadline)
    ).rejects.toThrow(/time budget exhausted/i);
  });

  describe('extractQuotationFromEmail', () => {
    const sampleRfq = {
      id: 'rfq-test-1',
      rfqNumber: 'RFQ-2026-00421',
      extractedEntities: [
        { itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unit: 'Nos' },
        { itemName: 'Gate Valve 100mm', quantity: 10, unit: 'Nos' },
      ],
    };

    test('returns an explicit failure without calling Gemini when no API key is set', async () => {
      GEMINI_CONFIG.API_KEY = '';
      global.fetch = jest.fn();
      const result = await gemini.extractQuotationFromEmail({ bodyText: 'Unit price: INR 9000' }, sampleRfq);
      expect(result.success).toBe(false);
      expect(result.status).toBe(EXTRACTION_STATUS.NOT_CONFIGURED);
      expect(result.error.length).toBeGreaterThan(0);
      expect(result.unitPrice).toBeNull();
      expect(result.totalPrice).toBeNull();
      expect(result.extractionMethod).toBeNull();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('returns an explicit failure instead of regex-estimated figures when Gemini errors', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(async () => ({ ok: false, status: 500, text: async () => 'error' }));
      const result = await gemini.extractQuotationFromEmail({ bodyText: 'Unit price: INR 9000, Lead time: 10 days' }, sampleRfq);
      expect(result.success).toBe(false);
      expect(result.status).not.toBe(EXTRACTION_STATUS.SUCCESS);
      expect(result.unitPrice).toBeNull();
      expect(result.lineItemQuotes).toEqual([]);
    });

    test('returns the figures Gemini states and leaves every unstated figure null, never a default', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify({ unitPrice: 15000, lineItemQuotes: [] })));
      const result = await gemini.extractQuotationFromEmail({ bodyText: 'Quotation body' }, sampleRfq);
      expect(result.success).toBe(true);
      expect(result.extractionMethod).toBe('gemini_ai');
      expect(result.unitPrice).toBe(15000);
      // Multi-line RFQs never fan out a single blanket unit price across all rows.
      expect(result.totalPrice).toBeNull();
      expect(result.lineItemQuotes).toEqual([]);
      expect(result.leadTimeDays).toBeNull();
      expect(result.warrantyYears).toBeNull();
      expect(result.paymentTerms).toBeNull();
      expect(result.complianceStatus).toBeNull();
      expect(result.taxes).toBeNull();
      expect(result.deliveryCharges).toBeNull();
    });

    test('keeps the figures Gemini states in full', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      const aiResponse = {
        unitPrice: 15000,
        totalPrice: 60000,
        leadTimeDays: 10,
        warrantyYears: 3,
        paymentTerms: '100% Against Dispatch',
        complianceStatus: 'Minor Exception',
        taxes: 18,
        deliveryCharges: 2500,
        deliveryDate: '2026-10-15',
        remarks: 'All items ex-stock',
        lineItemQuotes: [
          { itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unitPrice: 15000, totalPrice: 60000 },
        ],
      };
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify(aiResponse)));
      const result = await gemini.extractQuotationFromEmail({ bodyText: 'Quotation body' }, sampleRfq);
      expect(result).toMatchObject({
        success: true,
        unitPrice: 15000,
        totalPrice: 60000,
        leadTimeDays: 10,
        warrantyYears: 3,
        paymentTerms: '100% Against Dispatch',
        complianceStatus: 'Minor Exception',
        taxes: 18,
        deliveryCharges: 2500,
        deliveryDate: '2026-10-15',
        remarks: 'All items ex-stock',
      });
      expect(result.lineItemQuotes).toEqual([
        expect.objectContaining({ itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unitPrice: 15000, totalPrice: 60000 }),
      ]);
    });

    test('leaves a line unit price and total null when the email states no price and the RFQ line is unpriced', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      const aiResponse = { unitPrice: null, totalPrice: null, lineItemQuotes: [{ itemName: '', quantity: null }] };
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify(aiResponse)));
      const result = await gemini.extractQuotationFromEmail({ bodyText: 'Quotation body' }, sampleRfq);
      expect(result.success).toBe(true);
      expect(result.unitPrice).toBeNull();
      expect(result.totalPrice).toBeNull();
      expect(result.lineItemQuotes).toEqual([]);
    });

    test('parses Template A HTML table reply with Discount (%) and GST (%) and computes blank Amount (₹)', async () => {
      GEMINI_CONFIG.API_KEY = '';
      const htmlReply = `
        <table>
          <tr>
            <th>S.No</th><th>Item Description</th><th>Specs</th><th>Qty</th><th>UOM</th>
            <th>Unit Rate (₹)*</th><th>Discount (%)</th><th>GST (%)*</th><th>Amount (₹)</th>
          </tr>
          <tr>
            <td>1</td><td>Centrifugal Pump 150 m3/hr</td><td>SS316</td><td>4</td><td>Nos</td>
            <td>10000</td><td>10</td><td>18</td><td>[Amount]</td>
          </tr>
          <tr>
            <td>2</td><td>Gate Valve 100mm</td><td>PN16</td><td>10</td><td>Nos</td>
            <td>2000</td><td>0</td><td>12</td><td></td>
          </tr>
        </table>
        <table>
          <tr><th colspan="2">Commercial Terms</th></tr>
          <tr><td>Lead Time (Days)</td><td>5 Days</td></tr>
          <tr><td>Warranty (Years)</td><td>2 Years</td></tr>
          <tr><td>Payment Terms</td><td>Net 30 Days</td></tr>
          <tr><td>Remarks</td><td>Ex-works Pune</td></tr>
        </table>
      `;
      const result = await gemini.extractQuotationFromEmail({ bodyHtml: htmlReply, bodyText: '' }, sampleRfq);
      expect(result.success).toBe(true);
      expect(result.extractionMethod).toBe('template_a_table');
      expect(result.unitRate).toBe(10000);
      // Row 1 has 10% discount / 18% GST and Row 2 has 0% / 12%, so quote-level rates stay null (G-42).
      expect(result.discountPercent).toBeNull();
      expect(result.gstPercent).toBeNull();
      expect(result.leadTimeDays).toBe(5);
      expect(result.warranty).toBe('2 Years');
      expect(result.warrantyYears).toBe(2);
      expect(result.paymentTerms).toBe('Net 30 Days');
      expect(result.remarks).toBe('Ex-works Pune');
      expect(result.lineItemQuotes[0]).toMatchObject({
        unitRate: 10000,
        discountPercent: 10,
        gstPercent: 18,
        amount: 42480,
      });
      expect(result.lineItemQuotes[1]).toMatchObject({
        unitRate: 2000,
        discountPercent: 0,
        gstPercent: 12,
        amount: 22400,
      });
      expect(result.totalPrice).toBe(64880);
      expect(result.amount).toBe(64880);
    });

    test('parses Template A plain-text pipe-delimited reply and honors explicit Amount (₹)', async () => {
      GEMINI_CONFIG.API_KEY = '';
      const pipeReply = [
        'S.No | Item Description | Specs | Qty | UOM | Unit Rate (₹)* | Discount (%) | GST (%)* | Amount (₹)',
        '1 | Centrifugal Pump 150 m3/hr | SS316 | 4 | Nos | ₹12,000 | 5% | 18% | 53808',
        '',
        'Commercial Terms',
        'Lead Time (Days) | 7 Days',
        'Warranty (Years) | 1 Year',
        'Payment Terms | 50% Advance',
        'Remarks | Inclusive of packing',
      ].join('\n');
      const result = await gemini.extractQuotationFromEmail({ bodyText: pipeReply }, sampleRfq);
      expect(result.success).toBe(true);
      expect(result.extractionMethod).toBe('template_a_table');
      expect(result.unitRate).toBe(12000);
      expect(result.discountPercent).toBe(5);
      expect(result.gstPercent).toBe(18);
      expect(result.amount).toBe(53808);
      expect(result.leadTimeDays).toBe(7);
      expect(result.warrantyYears).toBe(1);
      expect(result.paymentTerms).toBe('50% Advance');
      expect(result.remarks).toBe('Inclusive of packing');
    });

    test('handles Template A unpriced rows, bracketed defaults, placeholder commercial terms, and computeLineItemAmount edge cases', async () => {
      expect(gemini.computeLineItemAmount(0, 100)).toBeNull();
      expect(gemini.computeLineItemAmount(2, -10)).toBeNull();
      expect(gemini.computeLineItemAmount(2, 100, 'invalid', 'bad')).toBe(200);

      GEMINI_CONFIG.API_KEY = '';
      const unpricedTable = [
        'S.No | Item Description | Specs | Qty | UOM | Unit Rate (₹)* | Discount (%) | GST (%)* | Amount (₹)',
        '1 | Centrifugal Pump 150 m3/hr | - | 4 | Nos | [Enter Rate] | [0] | [18] | [Amount]',
      ].join('\n');
      const unpricedResult = await gemini.extractQuotationFromEmail({ bodyText: unpricedTable }, sampleRfq);
      expect(unpricedResult.success).toBe(false);

      const bracketedTable = [
        'S.No | Item Description | Specs | Qty | UOM | Unit Rate (₹)* | Discount (%) | GST (%)* | Amount (₹)',
        'X | | - | | - | [500] | [0] | [18] | [Amount]',
        'Commercial Terms | ',
        'Lead Time (Days) | [e.g. 7 Days]',
        'Warranty (Years) | [e.g. 1 Year]',
        'Payment Terms | [e.g. Net 30 Days]',
        'Remarks | [e.g. Ex-works / Inclusive of packing]',
      ].join('\n');
      const bracketedResult = await gemini.extractQuotationFromEmail({ bodyText: bracketedTable }, sampleRfq);
      expect(bracketedResult.success).toBe(true);
      expect(bracketedResult.unitRate).toBe(500);
      expect(bracketedResult.discountPercent).toBe(0);
      expect(bracketedResult.gstPercent).toBe(18);
      // Blank item name no longer positionally matches sampleRfq[0] (G-42), so qty defaults to 1: 1 * 500 * 1.18 = 590.
      expect(bracketedResult.amount).toBe(590);
      expect(bracketedResult.leadTimeDays).toBeNull();
      expect(bracketedResult.warrantyYears).toBeNull();
      expect(bracketedResult.paymentTerms).toBeNull();
      expect(bracketedResult.remarks).toBe('');

      // Also cover Gemini AI lineItemQuotes with discountPercent + gstPercent and null totalPrice
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(async () =>
        geminiReply(JSON.stringify({
          unitPrice: 1000,
          lineItemQuotes: [{ itemName: 'Pump', quantity: 2, unitPrice: 1000, discountPercent: 10, gstPercent: 18 }],
        }))
      );
      const aiDiscountResult = await gemini.extractQuotationFromEmail({ bodyText: 'Rate 1000, 10% disc, 18% GST' }, sampleRfq);
      expect(aiDiscountResult.success).toBe(true);
      expect(aiDiscountResult.lineItemQuotes[0]).toMatchObject({
        discountPercent: 10,
        gstPercent: 18,
        totalPrice: 2124,
      });

      expect(gemini.computeLineItemAmount(1, 100)).toBe(100);
      expect(gemini.parseTemplateATableReply()).toBeNull();
      const shortRowAndNoDiscountCol = [
        'Item | Qty | Unit Rate | Amount',
        'Widget | 3 | 200 | ',
        'Note',
        'Lead Time | 4 Days',
      ].join('\n');
      const shortRes = gemini.parseTemplateATableReply({ bodyText: shortRowAndNoDiscountCol }, []);
      expect(shortRes.amount).toBe(600);
      expect(shortRes.leadTimeDays).toBe(4);
    });

    test('takes the unit price from the stated total only when the RFQ has items to divide by', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify({ totalPrice: 50000, lineItemQuotes: [] })));
      const result = await gemini.extractQuotationFromEmail({ bodyText: 'Total 50000' }, sampleRfq);
      // Multi-line RFQs never fabricate unitPrice via totalPrice / rfqItems.length.
      expect(result.unitPrice).toBeNull();
      expect(result.totalPrice).toBe(50000);
    });

    test('leaves the unit price null when no RFQ items exist to divide the stated total by', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify({ totalPrice: 50000 })));
      const result = await gemini.extractQuotationFromEmail({ bodyText: 'Total 50000' }, {});
      expect(result.unitPrice).toBeNull();
      expect(result.totalPrice).toBe(50000);
    });

    test('treats an unrecognised compliance status as not stated', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify({ unitPrice: 1200, complianceStatus: 'InvalidStatus' })));
      const result = await gemini.extractQuotationFromEmail({ text: 'Quote details' }, sampleRfq);
      expect(result.complianceStatus).toBeNull();
      expect(result.unitPrice).toBe(1200);
    });

    test('extractLineItems covers delivery location strings and default empty input', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify({
        documentTitle: 'Industrial Order',
        category: 'Valves',
        deliveryDate: '2026-12-31',
        deliveryLocation: 'Gate 4 Industrial Estate',
        deliveryCity: 'Pune',
        deliveryState: 'Maharashtra',
        deliveryPincode: '411001',
        estimatedBudget: 75000,
        items: [{ itemDescription: 'Control Valve DN50', quantity: 5 }]
      })));

      // Call extractLineItems with delivery location fields
      const res = await gemini.extractLineItems({
        documentText: 'Control Valve DN50 qty 5',
        fileName: 'valves.txt',
      });

      expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
      expect(res.deliveryLocation).toBe('Gate 4 Industrial Estate');
      expect(res.deliveryCity).toBe('Pune');
      expect(res.deliveryState).toBe('Maharashtra');
      expect(res.deliveryPincode).toBe('411001');

      // Call extractLineItems() with default empty parameter
      const emptyRes = await gemini.extractLineItems();
      expect(emptyRes.status).toBe(EXTRACTION_STATUS.NO_CONTENT);
    });

    test('derives a missing unit price from the stated line price, and keeps the stated line total', async () => {
      GEMINI_CONFIG.API_KEY = 'test-key';
      const aiResponse = {
        unitPrice: null,
        totalPrice: null,
        lineItemQuotes: [
          { itemName: 'Component Alpha', quantity: 2, unitPrice: 300, totalPrice: 600 },
        ],
      };
      global.fetch = jest.fn(async () => geminiReply(JSON.stringify(aiResponse)));
      const result = await gemini.extractQuotationFromEmail(
        { bodyText: 'Quoting 300' },
        { lineItems: [{ description: 'Component Alpha', quantity: 2 }] }
      );
      expect(result.unitPrice).toBe(300);
      expect(result.totalPrice).toBe(600);
      expect(result.lineItemQuotes[0]).toMatchObject({ itemName: 'Component Alpha', quantity: 2, unitPrice: 300, totalPrice: 600 });
    });
  });

  // ── Multi-worksheet extraction without arbitrary 10-item limit ─────────────
  describe('Enterprise QUA bulk RFQ extraction & validation', () => {
    describe('extractSpreadsheetLineItems unit handling', () => {
      test('leaves the unit null when the sheet states none, rather than filling in Nos', () => {
        const rows = gemini.extractSpreadsheetLineItems('Item Description | Qty\nCentrifugal Pump | 4');
        expect(rows).toHaveLength(1);
        expect(rows[0].quantity).toBe(4);
        expect(rows[0].unit).toBeNull();
      });

      test('keeps the unit the sheet states', () => {
        const rows = gemini.extractSpreadsheetLineItems('Item Description | Qty | Unit\nCentrifugal Pump | 4 | Sets');
        expect(rows).toHaveLength(1);
        expect(rows[0].unit).toBe('Sets');
      });
    });

    describe('parseValidQuantity', () => {
      test.each([
        [10, 10],
        ['25', 25],
        ['100.5', 100.5],
        ['1,500', 1500],
        ['10 Nos', 10],
        ['+50', 50],
      ])('parses valid positive quantity %p as %p', (input, expected) => {
        expect(gemini.parseValidQuantity(input)).toBe(expected);
      });

      test.each([0, '0', -5, '-10', '', '   ', null, undefined, 'N/A', 'invalid', '0 Nos'])(
        'returns null for invalid or non-positive quantity %p',
        (input) => {
          expect(gemini.parseValidQuantity(input)).toBeNull();
        }
      );
    });

    describe('matchHeaderField', () => {
      test.each([
        ['Item Description', 'itemDescription'],
        ['Product', 'itemDescription'],
        ['Material', 'itemDescription'],
        ['Quantity', 'quantity'],
        ['Qty', 'quantity'],
        ['Purchase Qty', 'quantity'],
        ['UOM', 'unit'],
        ['Unit of Measure', 'unit'],
        ['Technical Specification', 'specification'],
        ['Material Grade', 'specification'],
        ['Rate', 'unitPrice'],
        ['Unit Price', 'unitPrice'],
        ['Total Amount', 'totalPrice'],
        ['Manufacturer', 'brand'],
        ['Required By', 'targetDate'],
        ['Delivery City', 'deliveryCity'],
        ['Delivery State', 'deliveryState'],
        ['Pincode', 'deliveryPincode'],
        ['Destination', 'deliveryLocation'],
        ['Category', 'category'],
      ])('identifies %p as %p', (header, expected) => {
        expect(gemini.matchHeaderField(header)).toBe(expected);
      });

      test('returns null for non-matching or empty headers', () => {
        expect(gemini.matchHeaderField('')).toBeNull();
        expect(gemini.matchHeaderField('Unknown Random Header')).toBeNull();
        expect(gemini.matchHeaderField(123)).toBeNull();
      });
    });

    describe('extractSpreadsheetLineItems', () => {
      test('extracts all valid line items without arbitrary 10-item limit across multiple worksheets', () => {
        // Build 200 items across 2 worksheets: 100 valid items (50 per sheet) and 100 invalid items (50 per sheet)
        const sheet1Rows = [
          'Item Description | Technical Specifications | Qty | Unit | Unit Price',
        ];
        const sheet2Rows = [
          'Material | Specs | Order Qty | UOM | Rate',
        ];

        for (let i = 1; i <= 50; i++) {
          // Valid item: positive quantity
          sheet1Rows.push(`Mechanical Pump ${i} | SS316 Grade ${i}00 | ${10 + i} | Units | ${1000 * i}`);
          // Invalid item: 0 or empty quantity
          sheet1Rows.push(`Invalid Mechanical Item ${i} | Spec | 0 | Units | 500`);
        }

        for (let j = 1; j <= 50; j++) {
          // Valid item: positive quantity
          sheet2Rows.push(`Electrical Cable ${j} | 4-Core XLPE ${j}mm | ${100 + j} | Meters | ${50 * j}`);
          // Invalid item: negative or non-numeric quantity
          sheet2Rows.push(`Invalid Electrical Item ${j} | Spec | -5 | Meters | 200`);
        }

        const documentText = `SHEET: Mechanical\n${sheet1Rows.join('\n')}\n\nSHEET: Electrical\n${sheet2Rows.join('\n')}`;

        const extracted = gemini.extractSpreadsheetLineItems(documentText);

        // Exactly 100 valid items extracted (50 from Sheet 1, 50 from Sheet 2) out of 200 total items
        expect(extracted).toHaveLength(100);

        // Accurate extraction of item descriptions, quantities, units, technical specifications
        expect(extracted[0].itemName).toBe('Mechanical Pump 1');
        expect(extracted[0].quantity).toBe(11);
        expect(extracted[0].unit).toBe('Units');
        expect(extracted[0].technicalSpecs).toBe('SS316 Grade 100');
        expect(extracted[0].category).toBe('Mechanical');
        expect(extracted[0].unitPrice).toBe(1000);

        const lastSheet1 = extracted[49];
        expect(lastSheet1.itemName).toBe('Mechanical Pump 50');
        expect(lastSheet1.quantity).toBe(60);

        const firstSheet2 = extracted[50];
        expect(firstSheet2.itemName).toBe('Electrical Cable 1');
        expect(firstSheet2.quantity).toBe(101);
        expect(firstSheet2.unit).toBe('Meters');
        expect(firstSheet2.technicalSpecs).toBe('4-Core XLPE 1mm');
        expect(firstSheet2.category).toBe('Electrical');

        const lastSheet2 = extracted[99];
        expect(lastSheet2.itemName).toBe('Electrical Cable 50');
        expect(lastSheet2.quantity).toBe(150);

        // Zero invalid items were included
        expect(extracted.some((item) => item.itemName.startsWith('Invalid'))).toBe(false);
      });

      test('handles sheet without explicit SHEET: header and infers column mapping', () => {
        const text = [
          'Flanged Ball Valve | 25 | Nos | Forged Steel',
          'Globe Valve | 15 | Nos | Bronze',
          'Unusable Zero Qty Valve | 0 | Nos | Cast Iron',
        ].join('\n');

        const extracted = gemini.extractSpreadsheetLineItems(text);
        expect(extracted).toHaveLength(2);
        expect(extracted[0].itemName).toBe('Flanged Ball Valve');
        expect(extracted[0].quantity).toBe(25);
        expect(extracted[0].unit).toBe('Nos');
        expect(extracted[0].technicalSpecs).toBe('Forged Steel');
      });

      test('splits compound description into itemName and specification if no separate spec column', () => {
        const text = [
          'Description | Qty | Unit',
          'Industrial Gate Valve 4 inch, SS304, Class 150 | 12 | Nos',
        ].join('\n');

        const extracted = gemini.extractSpreadsheetLineItems(text);
        expect(extracted).toHaveLength(1);
        expect(extracted[0].itemName).toBe('Industrial Gate Valve 4 inch');
        expect(extracted[0].technicalSpecs).toBe('SS304, Class 150');
        expect(extracted[0].quantity).toBe(12);
        expect(extracted[0].unit).toBe('Nos');
      });

      test('correctly processes rows with optional columns, empty descriptions, repeating headers, and non-pipe lines', () => {
        const text = [
          'SHEET: NotesOnlySheet',
          'This sheet has no pipes at all',
          '',
          'SHEET: FullDataSheet',
          'Item Description | Quantity | Unit | Specifications | Brand | Unit Price | Total Price | Required By | Delivery Location | City | State | Pincode | Category',
          'Single cell line without pipe',
          ' | 10 | Nos | | | | | | | | | | ',
          'Item Description | 10 | Nos | | | | | | | | | | ',
          'Complete Pump | 5 | Units | Centrifugal 500 GPM | Kirloskar | 1000 | 5000 | 2026-12-01 | Plant A | Pune | MH | 411001 | Mechanical',
          'Bare Minimum Valve | 2 | Nos | | | | | | | | | | ',
        ].join('\n');

        const extracted = gemini.extractSpreadsheetLineItems(text);
        expect(extracted).toHaveLength(2);

        expect(extracted[0].itemName).toBe('Complete Pump');
        expect(extracted[0].quantity).toBe(5);
        expect(extracted[0].unit).toBe('Units');
        expect(extracted[0].technicalSpecs).toBe('Centrifugal 500 GPM');
        expect(extracted[0].brand).toBe('Kirloskar');
        expect(extracted[0].unitPrice).toBe(1000);
        expect(extracted[0].totalPrice).toBe(5000);
        expect(extracted[0].targetDate).toBe('2026-12-01');
        expect(extracted[0].deliveryLocation).toBe('Plant A');
        expect(extracted[0].deliveryCity).toBe('Pune');
        expect(extracted[0].deliveryState).toBe('MH');
        expect(extracted[0].deliveryPincode).toBe('411001');
        expect(extracted[0].category).toBe('Mechanical');

        expect(extracted[1].itemName).toBe('Bare Minimum Valve');
        expect(extracted[1].quantity).toBe(2);
        expect(extracted[1].unit).toBe('Nos');
        expect(extracted[1].technicalSpecs).toBe('');
        expect(extracted[1].brand).toBeUndefined();
        expect(extracted[1].deliveryLocation).toBeUndefined();
      });

      test('returns empty array for empty or whitespace document', () => {
        expect(gemini.extractSpreadsheetLineItems('')).toEqual([]);
        expect(gemini.extractSpreadsheetLineItems('   \n  ')).toEqual([]);
        expect(gemini.extractSpreadsheetLineItems(null)).toEqual([]);
      });

      test('extracts Target Delivery Date column header, Julian serial dates and metadata', () => {
        const text = [
          'SHEET: Requisition',
          'Target Delivery Date | 2026-11-25',
          'Item Description | Quantity | Unit | Target Delivery Date',
          'Centrifugal Pump | 5 | Nos | 2026-11-25',
          'Submersible Pump | 3 | Nos | 46351',
          'Sluice Valve | 10 | Nos | 25/11/2026',
        ].join('\n');

        const extracted = gemini.extractSpreadsheetLineItems(text);
        expect(extracted).toHaveLength(3);
        expect(extracted[0].targetDate).toBe('2026-11-25');
        expect(extracted[1].targetDate).toBe('2026-11-25');
        expect(extracted[2].targetDate).toBe('2026-11-25');
      });

      test('extracts 2026-11-15 target delivery date and ignores vendor quoted delivery date from quote comparison', () => {
        const text = [
          'REQUEST FOR QUOTATION (RFQ) – REQUIREMENT SHEET | | |',
          'RFQ Issue Date | 2026-11-05 | | Target Delivery Date (B9) = 15/11/2026, as provided by user; drives all sheets.',
          'Quotation Due Date | 2026-11-08 | | Issue & due dates are assumed placeholders – please update.',
          'Target Delivery Date | 2026-11-15 | |',
          'Delivery Location | | |',
          'Payment Terms | | |',
          'Currency | INR | |',
          'Days from Issue to Target Delivery | 46341 | |',
          'Days Remaining from Today | 10 | |',
          'RFQ REQUIREMENTS & TARGET DELIVERY | | | | | | | | | | |',
          'Target Delivery Date (from RFQ Header): | | | 2026-11-15 | | Edit yellow cells only. Row 5 is an example – overwrite it. | | | | | |',
          'Sr No | RFQ No | Item Code | Item Description | Technical Specification | Qty | UoM | Required Delivery Date | Days to Deliver (from Issue) | Delivery Location | Priority | Remarks',
          '1 | RFQ-2026-001 | ITM-001 | Sample item – replace | Grade / size / standard | 100 | Nos | 2026-11-15 | 10 | 0 | High | Example row',
          'VENDOR QUOTE COMPARISON vs TARGET DELIVERY | | | | | | | | | | | | | | |',
          'Target Delivery Date: | | 2026-11-15 | | | | | | | | | | | | |',
          'Sr No | Item Description | Qty | UoM | Vendor Name | Quoted Unit Price | Total Price | Quoted Delivery Date | Variance (Days) | Meets Target? | Payment Terms | Validity | Remarks | | Summary |',
          '1 | Sample item – replace | 100 | Nos | Vendor A (example) | 250 | 25000 | 2026-11-14 | -1 | Yes | 30 days | | Example quote – overwrite | | Quotes received | 2',
          '2 | Sample item – replace | 100 | Nos | Vendor B (example) | 240 | 24000 | 2026-11-18 | 3 | No | 45 days | | Example quote – overwrite | | Meeting target | 1'
        ].join('\n');

        const extracted = gemini.extractSpreadsheetLineItems(text);
        expect(extracted).toHaveLength(1);
        expect(extracted[0].itemName).toBe('Sample item – replace');
        expect(extracted[0].quantity).toBe(100);
        expect(extracted[0].targetDate).toBe('2026-11-15');
      });

      test('accurately extracts line items from email tables with SR No. | Material Description | Quantity', () => {
        const emailTable = [
          'SR No. | Material Description | Quantity',
          '1 | DELL: Intel Core i3 Processor, 12th Gen | 1',
          '4 | 4 MP IP CAMERA (MAKE UNV) | 2',
          '6 | 4 TB HDD SEAGATE | 1',
          '11 | THERMAL PRINTER PAPER ROLL | 100',
        ].join('\n');

        const extracted = gemini.extractSpreadsheetLineItems(emailTable);
        expect(extracted).toHaveLength(4);
        expect(extracted[0].itemName).toBe('DELL: Intel Core i3 Processor');
        expect(extracted[0].quantity).toBe(1);
        expect(extracted[1].itemName).toBe('4 MP IP CAMERA (MAKE UNV)');
        expect(extracted[1].quantity).toBe(2);
        expect(extracted[2].itemName).toBe('4 TB HDD SEAGATE');
        expect(extracted[2].quantity).toBe(1);
        expect(extracted[3].itemName).toBe('THERMAL PRINTER PAPER ROLL');
        expect(extracted[3].quantity).toBe(100);
      });

      test('fallback column inference distinguishes leading serial numbers from quantities when headers are missing', () => {
        const headerlessTable = [
          '1 | Industrial Valve 2 inch | 10',
          '2 | Pneumatic Actuator | 5',
          '3 | Flange Gasket | 50',
        ].join('\n');

        const extracted = gemini.extractSpreadsheetLineItems(headerlessTable);
        expect(extracted).toHaveLength(3);
        expect(extracted[0].itemName).toBe('Industrial Valve 2 inch');
        expect(extracted[0].quantity).toBe(10);
        expect(extracted[1].itemName).toBe('Pneumatic Actuator');
        expect(extracted[1].quantity).toBe(5);
        expect(extracted[2].itemName).toBe('Flange Gasket');
        expect(extracted[2].quantity).toBe(50);
      });
    });

    describe('extractLineItems integration with large multi-worksheet text', () => {
      test('rejects a truncated 10-item answer for a 100-row sheet instead of reading the rows itself', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key';
        const sample10 = Array.from({ length: 10 }, (_, i) => ({ itemDescription: `Sample Item ${i + 1}`, quantity: i + 1, unit: 'Units' }));
        global.fetch = jest.fn().mockResolvedValueOnce(geminiReply(JSON.stringify({ items: sample10 })))
          .mockResolvedValue(geminiReply(JSON.stringify({ items: [] })));
        const sheetLines = ['Item | Qty | Unit | Specs'];
        for (let i = 1; i <= 100; i++) {
          sheetLines.push(`Procurement Item ${i} | ${i * 5} | Units | Spec ${i}`);
        }
        const result = await gemini.extractLineItems({
          documentText: `SHEET: Main\n${sheetLines.join('\n')}`,
          fileName: 'BulkRFQ.xlsx',
        });
        expect(result.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
        expect(result.lineItems).toEqual([]);
        expect(result.error).toBe('Gemini returned only 10 of about 50 rows in part 1 of 2');
      });
    });
    describe('POST /api/rfqs/extract with 200 items (100 valid, 100 invalid)', () => {
      test('extracts, validates, classifies, and saves all 100 valid items into draft RFQ', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key';

        // Build 200 items in tabular documentText (100 valid, 100 invalid)
        const rows = ['Item Description | Technical Specifications | Quantity | Unit | Price'];
        for (let i = 1; i <= 100; i++) {
          rows.push(`Centrifugal Pump Model ${i} | SS316 500 GPM | ${10 + i} | Units | ${5000}`);
          // Invalid row with missing or non-positive quantity
          rows.push(`Unusable Scrap ${i} | N/A | 0 | Units | 0`);
        }

        const documentText = `SHEET: Mechanical Spares\n${rows.join('\n')}`;

        // Answers like the model: every row in the batch, including the zero-quantity ones.
        global.fetch = jest.fn(async (url, opts) => {
          const prompt = JSON.parse(opts.body).contents[0].parts.map((p) => p.text || '').join('\n');
          const items = [...prompt.matchAll(/^((?:Centrifugal Pump Model|Unusable Scrap) \d+) \| [^|]+ \| (\d+) \|/gm)].map(
            (m) => ({ itemDescription: m[1], quantity: Number(m[2]), unit: 'Units' })
          );
          return geminiReply(JSON.stringify({ documentTitle: 'Bulk 100 Pump Procurement', category: 'Mechanical', items }));
        });
        const res = await request(app)
          .post('/api/rfqs/extract')
          .set(authHeader('buyer'))
          .send({ fileName: 'Bulk_200_Items.xlsx', documentText });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data.extractedEntities).toHaveLength(100);
        expect(res.body.classification.accepted).toBe(100);

        // Validate first and last extracted items
        expect(res.body.data.extractedEntities[0].itemName).toBe('Centrifugal Pump Model 1');
        expect(res.body.data.extractedEntities[0].quantity).toBe(11);
        expect(res.body.data.extractedEntities[0].unit).toBe('Units');

        expect(res.body.data.extractedEntities[99].itemName).toBe('Centrifugal Pump Model 100');
        expect(res.body.data.extractedEntities[99].quantity).toBe(110);

        // Zero invalid scrap items were accepted
        expect(
          res.body.data.extractedEntities.some((entity) => entity.itemName.startsWith('Unusable Scrap'))
        ).toBe(false);
      });
    });

    describe('Truncated JSON Auto-Recovery & Fast Model Failover', () => {
      test('repairTruncatedJson parses clean JSON without modification', () => {
        const input = JSON.stringify({ documentTitle: 'Clean RFQ', items: [{ itemDescription: 'Pipe', quantity: 10 }] });
        const res = gemini.repairTruncatedJson(input);
        expect(res).toEqual({ documentTitle: 'Clean RFQ', items: [{ itemDescription: 'Pipe', quantity: 10 }] });
      });

      test('repairTruncatedJson returns null on invalid or non-string input', () => {
        expect(gemini.repairTruncatedJson(null)).toBeNull();
        expect(gemini.repairTruncatedJson(123)).toBeNull();
        expect(gemini.repairTruncatedJson('not a json string')).toBeNull();
      });

      test('repairTruncatedJson salvages items when truncated midway through an item', () => {
        const truncated = `{\n  "documentTitle": "RFQ-2026-0202",\n  "items": [\n    {\n      "itemDescription": "Bolt M8",\n      "quantity": 10,\n      "unit": "PCS"\n    },\n    {\n      "itemDescription": "Nut M8",\n      "deliveryState": nul`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.documentTitle).toBe('RFQ-2026-0202');
        expect(res.items).toHaveLength(1);
        expect(res.items[0].itemDescription).toBe('Bolt M8');
        expect(res.items[0].quantity).toBe(10);
      });

      test('repairTruncatedJson salvages items when truncated after a comma in items array', () => {
        const truncated = `{\n  "documentTitle": "RFQ-2026-0202",\n  "items": [\n    {\n      "itemDescription": "Hex Nut M10",\n      "quantity": 50\n    },`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.items).toHaveLength(1);
        expect(res.items[0].itemDescription).toBe('Hex Nut M10');
      });

      test('repairTruncatedJson handles fenced markdown code blocks with truncated items', () => {
        const truncated = `\`\`\`json\n{\n  "items": [\n    {\n      "itemDescription": "Steel Flange",\n      "quantity": 5\n    }\n`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.items).toHaveLength(1);
        expect(res.items[0].itemDescription).toBe('Steel Flange');
      });

      test('repairTruncatedJson generic structural recovery appends missing brackets and braces', () => {
        const truncated = `{\n  "documentTitle": "Test Title",\n  "metadata": {\n    "author": "Buyer"`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.documentTitle).toBe('Test Title');
      });

      test('parseExtractionJson automatically salvages truncated model output', () => {
        const truncated = `{\n  "items": [\n    {\n      "itemDescription": "Gasket 2 inch",\n      "quantity": 100\n    },\n    {\n      "itemDesc`;
        const res = gemini.parseExtractionJson(truncated);
        expect(res).not.toBeNull();
        expect(res.items).toHaveLength(1);
        expect(res.items[0].itemDescription).toBe('Gasket 2 inch');
      });

      test('callModel throws with skipKeyRetry on 503 Overloaded response', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key-1';
        global.fetch = jest.fn(async () => ({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          text: async () => 'Model overloaded',
        }));

        await expect(
          gemini.callModel('gemini-3.8-flash', { contents: [] }, 5000)
        ).rejects.toMatchObject({
          status: 503,
          skipKeyRetry: true,
        });
      });

      test('callModel throws with noKeyRetry when HTTP 200 response contains unparseable content', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key-1';
        global.fetch = jest.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: 'Plain text without any braces or json structure' }] } }],
          }),
        }));

        await expect(
          gemini.callModel('gemini-3.8-flash', { contents: [] }, 5000)
        ).rejects.toMatchObject({
          noKeyRetry: true,
        });
      });

      test('repairTruncatedJson handles escaped quotes and backslashes in unclosed strings', () => {
        const truncated = `{\n  "title": "Item with \\"quoted\\" specs and \\\\ path",\n  "description": "Unfinished string`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.title).toContain('quoted');
      });

      test('repairTruncatedJson handles array recovery when trailing comma is present before closure', () => {
        const truncated = `{\n  "items": [\n    {\n      "itemDescription": "Steel Beam",\n      "quantity": 12,\n    },\n    {\n      "broken":`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.items).toHaveLength(1);
        expect(res.items[0].itemDescription).toBe('Steel Beam');
      });

      test('callModel with multiple keys does not loop on 503 and immediately throws skipKeyRetry', async () => {
        process.env.GEMINI_API_KEYS = 'key-1,key-2,key-3';
        const attemptedKeys = [];
        global.fetch = jest.fn(async (url, opts) => {
          attemptedKeys.push(opts?.headers?.['x-goog-api-key']);
          return {
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            text: async () => 'High demand spikes',
          };
        });

        await expect(
          gemini.callModel('gemini-3.8-flash', { contents: [] }, 5000)
        ).rejects.toMatchObject({
          status: 503,
          skipKeyRetry: true,
        });
        expect(attemptedKeys).toHaveLength(1); // Only 1 attempt made, did not waste time trying key-2 and key-3
      });

      test('repairTruncatedJson trims to lastSafePos when unclosed trailing field value is malformed', () => {
        const truncated = `{\n  "docTitle": "Valid Title",\n  "meta": { "valid": 1 },\n  "brokenField": unfin`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.docTitle).toBe('Valid Title');
      });
      test('repairTruncatedJson salvages compact array rows when truncated midway through an item', () => {
        const truncated = `{\n  "documentTitle": "RFQ Bulk 500",\n  "items": [\n    ["Ball Valve 2 inch", 10, "Nos", "SS316", 1200, 12000],\n    ["Gate Valve 4 inch", 5, "Nos", "Cast Iron", 4500, 22500],\n    ["Check Valve 1 inch", 20, "Nos", "SS304`;
        const res = gemini.repairTruncatedJson(truncated);
        expect(res).not.toBeNull();
        expect(res.documentTitle).toBe('RFQ Bulk 500');
        expect(res.items).toHaveLength(2);
        expect(res.items[0][0]).toBe('Ball Valve 2 inch');
        expect(res.items[1][0]).toBe('Gate Valve 4 inch');
      });
    });

    describe('Mandatory Category Generation & inferCategoryFromLineItems', () => {
      test('returns null for empty or invalid line items', () => {
        expect(gemini.inferCategoryFromLineItems([])).toBeNull();
        expect(gemini.inferCategoryFromLineItems(null)).toBeNull();
        expect(gemini.inferCategoryFromLineItems(undefined)).toBeNull();
      });

      test('infers major category from items with stated minor category', () => {
        const items = [
          { itemName: 'Custom Item 1', category: 'Pumps & Accessories' },
          { itemName: 'Custom Item 2', category: 'Pumps & Accessories' },
        ];
        expect(gemini.inferCategoryFromLineItems(items)).toBe('Engineering Spares - Mechanical');
      });

      test('infers major category from items with stated canonical major category', () => {
        const items = [
          { itemName: 'Item 1', category: 'Civil Works' },
          { itemName: 'Item 2', category: 'Civil Works' },
        ];
        expect(gemini.inferCategoryFromLineItems(items)).toBe('Civil Works');
      });

      test('infers category from keywords in item description and specs', () => {
        const items = [
          { itemName: 'Heavy Centrifugal Pump', technicalSpecs: 'High pressure SS316' },
          { itemName: 'Electric motor 50HP', technicalSpecs: '415V 3-phase' },
        ];
        expect(gemini.inferCategoryFromLineItems(items)).toBe('Engineering Spares - Mechanical');
      });

      test('falls back to Others – New Product when items have no keyword or category match', () => {
        const items = [
          { itemName: 'Unknown widget 9999', technicalSpecs: 'xyz unknown' },
        ];
        expect(gemini.inferCategoryFromLineItems(items)).toBe('Others – New Product');
      });

      test('extractLineItems automatically populates category when model returns null', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key';
        global.fetch = jest.fn().mockResolvedValue(
          geminiReply(
            JSON.stringify({
              documentTitle: 'Pump and Valve Procurement',
              category: null,
              items: [
                ['Centrifugal Pump 500 GPM', 10, 'Nos', 'SS316'],
                ['Gate Valve 2 inch', 20, 'Nos', 'Class 150'],
              ],
            })
          )
        );

        const res = await gemini.extractLineItems({ documentText: 'Pump and Valve Procurement' });
        expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(res.category).toBe('Engineering Spares - Mechanical');
        expect(res.majorCategory).toBe('Engineering Spares - Mechanical');
        expect(res.minorCategory).toBeTruthy();
        expect(res.lineItems).toHaveLength(2);
      });

      test('inferMinorCategoryFromLineItems infers minor category from line item keywords and taxonomy', () => {
        const pumpItems = [
          { itemName: 'Centrifugal Pump 500 GPM', technicalSpecs: 'SS316 impeller' },
        ];
        const minor = gemini.inferMinorCategoryFromLineItems(pumpItems, 'Engineering Spares - Mechanical');
        expect(minor).toBeTruthy();
        expect(typeof minor).toBe('string');

        // When items have no matches, falls back to default minor for major
        const unknownItems = [{ itemName: 'Unknown widget 9999', technicalSpecs: 'xyz unknown' }];
        const defaultMinor = gemini.inferMinorCategoryFromLineItems(unknownItems, 'Civil Works');
        expect(defaultMinor).toBe('Plumbing');

        // When empty or invalid, falls back safely
        expect(gemini.inferMinorCategoryFromLineItems([])).toBe('Office & security Cabins');
        expect(gemini.inferMinorCategoryFromLineItems(null, 'Civil Works')).toBe('Plumbing');
      });

      test('extractLineItems extracts mandatory minorCategory when model provides both major and minor', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key';
        global.fetch = jest.fn().mockResolvedValue(
          geminiReply(
            JSON.stringify({
              documentTitle: 'Civil Works Procurement',
              majorCategory: 'Civil Works',
              minorCategory: 'Plumbing',
              category: 'Plumbing',
              items: [
                { itemName: 'PVC Pipes 4 inch', quantity: 50, unit: 'Nos', technicalSpecs: 'Schedule 40', minorCategory: 'Plumbing', majorCategory: 'Civil Works' },
              ],
            })
          )
        );

        const res = await gemini.extractLineItems({ documentText: 'Civil Works BOQ' });
        expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(res.majorCategory).toBe('Civil Works');
        expect(res.minorCategory).toBe('Plumbing');
        expect(res.category).toBe('Civil Works');
        expect(res.lineItems[0].minorCategory).toBe('Plumbing');
        expect(res.lineItems[0].majorCategory).toBe('Civil Works');
      });

      test('extractLineItems infers mandatory minorCategory when model only provides minor in category', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key';
        global.fetch = jest.fn().mockResolvedValue(
          geminiReply(
            JSON.stringify({
              documentTitle: 'Valve Requisition',
              category: 'Valves',
              items: [
                ['Cast Iron Ball Valve 2 inch', 10, 'Nos', 'Class 150'],
              ],
            })
          )
        );

        const res = await gemini.extractLineItems({ documentText: 'Valves requirement' });
        expect(res.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(res.majorCategory).toBe('Engineering Spares - Mechanical');
        expect(res.minorCategory).toBeTruthy();
      });

      test('toRawLineItems covers compact array variations with category, brand, date, and location', () => {
        const parsed = {
          items: [
            ['Item A', 10, 'Nos', 'Spec A', 100, 1000, 'Civil Works', '2026-12-01', 'Mumbai'],
            ['Item B', 5, 'Nos', 'Spec B', 50, 250, 'Tata', '2026-12-05', 'Delhi'],
            ['Item C', 2, 'Nos', 'Spec C', 20, 40, 'Tata', 'Plumbing', '2026-12-10', 'Bangalore'],
          ],
        };
        const raw = gemini.toRawLineItems(parsed);
        expect(raw).toHaveLength(3);
        expect(raw[0].category).toBe('Civil Works');
        expect(raw[0].targetDate).toBe('2026-12-01');
        expect(raw[0].deliveryLocation).toBe('Mumbai');
        expect(raw[1].brand).toBe('Tata');
        expect(raw[1].targetDate).toBe('2026-12-05');
        expect(raw[1].deliveryLocation).toBe('Delhi');
        expect(raw[2].brand).toBe('Tata');
        expect(raw[2].category).toBe('Plumbing');
        expect(raw[2].targetDate).toBe('2026-12-10');
        expect(raw[2].deliveryLocation).toBe('Bangalore');
      });

      test('toRawLineItems reads the brand that follows the category as a brand, never as a date', () => {
        const row = (...trailing) => ['Item', 1, 'Nos', 'Spec', null, null, ...trailing];
        const [afterCategory, afterUnknownCategory, dateWithoutBrand, gapBeforeDate, brandBeforeDate, locationOnly] =
          gemini.toRawLineItems({
            items: [
              row('Plumbing', 'DEUTSCH'),
              row('Not In Taxonomy', 'AMPHENOL', '2026-12-01'),
              row('Plumbing', '01/12/2026', 'Pune'),
              row('Plumbing', null, '2026-12-02', 'Chennai'),
              row('Tata', '12 Dec 2026', 'Delhi'),
              row('Plumbing', null, null, 'Mumbai'),
            ],
          });

        expect(afterCategory).toMatchObject({ category: 'Plumbing', brand: 'DEUTSCH', targetDate: '' });
        expect(afterUnknownCategory).toMatchObject({ category: '', brand: 'AMPHENOL', targetDate: '2026-12-01' });
        expect(dateWithoutBrand).toMatchObject({ targetDate: '01/12/2026', deliveryLocation: 'Pune' });
        expect(dateWithoutBrand.brand).toBeUndefined();
        expect(gapBeforeDate).toMatchObject({ targetDate: '2026-12-02', deliveryLocation: 'Chennai' });
        expect(brandBeforeDate).toMatchObject({ brand: 'Tata', targetDate: '12 Dec 2026', deliveryLocation: 'Delhi' });
        expect(locationOnly).toMatchObject({ targetDate: '', deliveryLocation: 'Mumbai' });
      });

      test('keeps a structured specification and adds a separately returned make to it', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key';
        global.fetch = jest.fn().mockResolvedValueOnce(
          geminiReply(
            JSON.stringify({
              items: [
                ['Induction Motor', 2, 'Nos', ['IE3', '415V'], null, null, 'Plumbing', 'ABB'],
                { d: 'Transformer', q: 1, u: 'Nos', s: { Rating: '100 kVA', Make: 'BHEL' }, b: 'BHEL' },
              ],
            })
          )
        );

        const res = await gemini.extractLineItems({ documentText: 'Motors and transformers' });

        expect(res.lineItems.map((it) => it.technicalSpecs)).toEqual([
          'IE3 | 415V | Brand: ABB',
          'Rating: 100 kVA | Make: BHEL',
        ]);
      });

      test('extractLineItems covers fallback branches for major/minor category resolution', async () => {
        GEMINI_CONFIG.API_KEY = 'test-key';

        // 1. Unrecognized major and minor falling back to Others - New Product and default minor
        global.fetch = jest.fn().mockResolvedValueOnce(
          geminiReply(
            JSON.stringify({
              documentTitle: 'Exotic Requisition',
              majorCategory: 'Unknown Nonexistent Major',
              minorCategory: 'Unknown Nonexistent Minor',
              items: [
                ['Unknown Alien Artifact', 1, 'Unit', 'Unknown tech'],
              ],
            })
          )
        );
        const res1 = await gemini.extractLineItems({ documentText: 'Alien Artifact' });
        expect(res1.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(res1.majorCategory).toBe('Others – New Product');
        expect(res1.minorCategory).toBe('Office & security Cabins');

        // 2. Model returns rawMinor whose taxonomy major matches resolvedMajor
        global.fetch = jest.fn().mockResolvedValueOnce(
          geminiReply(
            JSON.stringify({
              documentTitle: 'Hardware Spares',
              majorCategory: 'Engineering Spares - Mechanical',
              minorCategory: 'Hardwares',
              items: [
                { itemName: 'Hex Bolt M12', quantity: 100, unit: 'Nos', category: 'Hardwares' },
              ],
            })
          )
        );
        const res2 = await gemini.extractLineItems({ documentText: 'Hardware Spares' });
        expect(res2.status).toBe(EXTRACTION_STATUS.SUCCESS);
        expect(res2.minorCategory).toBe('Hardwares');
        expect(res2.lineItems[0].minorCategory).toBe('Hardwares');

        // 3. inferMinorCategoryFromLineItems with matching pair in items
        const itemsWithMinor = [
          { itemName: 'Pipes', minorCategory: 'Plumbing', technicalSpecs: 'PVC' },
        ];
        const inferredMinor = gemini.inferMinorCategoryFromLineItems(itemsWithMinor, 'Civil Works');
        expect(inferredMinor).toBe('Plumbing');
      });
    });
  });

  describe('parseSpreadsheetDate comprehensive branch coverage', () => {
    it('handles null, undefined, and empty string inputs', () => {
      expect(gemini.parseSpreadsheetDate(null)).toBe('');
      expect(gemini.parseSpreadsheetDate(undefined)).toBe('');
      expect(gemini.parseSpreadsheetDate('')).toBe('');
      expect(gemini.parseSpreadsheetDate('   ')).toBe('');
    });

    it('handles Excel Julian serial numbers in and out of range', () => {
      expect(gemini.parseSpreadsheetDate('45600')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(gemini.parseSpreadsheetDate('45600.5')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(gemini.parseSpreadsheetDate('20000')).toBe('20000-01-01');
      expect(gemini.parseSpreadsheetDate('75000')).toBe('75000-01-01');
    });

    it('handles ISO YYYY-MM-DD directly', () => {
      expect(gemini.parseSpreadsheetDate('2026-11-20')).toBe('2026-11-20');
    });

    it('handles DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY formats and invalid date boundaries', () => {
      expect(gemini.parseSpreadsheetDate('21/11/2026')).toBe('2026-11-21');
      expect(gemini.parseSpreadsheetDate('21-11-2026')).toBe('2026-11-21');
      expect(gemini.parseSpreadsheetDate('21.11.2026')).toBe('2026-11-21');
      expect(gemini.parseSpreadsheetDate('5/6/2026')).toBe('2026-06-05');

      expect(gemini.parseSpreadsheetDate('15/13/2026')).toBe('15/13/2026');
      expect(gemini.parseSpreadsheetDate('15/00/2026')).toBe('15/00/2026');
      expect(gemini.parseSpreadsheetDate('32/05/2026')).toBe('32/05/2026');
      expect(gemini.parseSpreadsheetDate('00/05/2026')).toBe('00/05/2026');
    });

    it('handles ISO timestamp strings with timezone offsets and regular dates', () => {
      expect(gemini.parseSpreadsheetDate('2026-11-20T18:30:00.000Z')).toBe('2026-11-21');
      expect(gemini.parseSpreadsheetDate('2026-11-20 18:30:00Z')).toBe('2026-11-21');
      expect(gemini.parseSpreadsheetDate('2026-11-20T18:30:00')).toBe('2026-11-21');
      expect(gemini.parseSpreadsheetDate('November 21, 2026')).toBe('2026-11-21');
      expect(gemini.parseSpreadsheetDate('completely-invalid-date')).toBe('completely-invalid-date');
    });
  });

  describe('RFQ Unit and Quantity Extraction Enhancement', () => {
    describe('matchHeaderField for expanded quantity and unit synonyms', () => {
      it('matches quantity headers with embedded units or synonyms', () => {
        expect(gemini.matchHeaderField('Qty (Nos)')).toBe('quantity');
        expect(gemini.matchHeaderField('Qty in Nos')).toBe('quantity');
        expect(gemini.matchHeaderField('Qty (Pcs)')).toBe('quantity');
        expect(gemini.matchHeaderField('Qty (Units)')).toBe('quantity');
        expect(gemini.matchHeaderField('Qty (Mtr)')).toBe('quantity');
        expect(gemini.matchHeaderField('Qty (Kg)')).toBe('quantity');
        expect(gemini.matchHeaderField('Order Qty (Sets)')).toBe('quantity');
        expect(gemini.matchHeaderField('Total Qty')).toBe('quantity');
        expect(gemini.matchHeaderField('Total Quantity')).toBe('quantity');
        expect(gemini.matchHeaderField('Ordered Qty')).toBe('quantity');
        expect(gemini.matchHeaderField('Required Qty')).toBe('quantity');
        expect(gemini.matchHeaderField('Indent Qty')).toBe('quantity');
        expect(gemini.matchHeaderField('BOQ Qty')).toBe('quantity');
        expect(gemini.matchHeaderField('Scope Qty')).toBe('quantity');
        expect(gemini.matchHeaderField('No. of Units')).toBe('quantity');
        expect(gemini.matchHeaderField('Number of Units')).toBe('quantity');
        expect(gemini.matchHeaderField('Quantities')).toBe('quantity');
      });

      it('matches unit headers with synonyms and variations', () => {
        expect(gemini.matchHeaderField('Unit')).toBe('unit');
        expect(gemini.matchHeaderField('UOM')).toBe('unit');
        expect(gemini.matchHeaderField('Units')).toBe('unit');
        expect(gemini.matchHeaderField('Unit of Measure')).toBe('unit');
        expect(gemini.matchHeaderField('Unit of Measurement')).toBe('unit');
        expect(gemini.matchHeaderField('Units of Measure')).toBe('unit');
        expect(gemini.matchHeaderField('Unit/UOM')).toBe('unit');
        expect(gemini.matchHeaderField('UOM/Unit')).toBe('unit');
        expect(gemini.matchHeaderField('Unit of Issue')).toBe('unit');
        expect(gemini.matchHeaderField('Measurement Unit')).toBe('unit');
        expect(gemini.matchHeaderField('Unit Type')).toBe('unit');
        expect(gemini.matchHeaderField('UM')).toBe('unit');
      });
    });

    describe('extractUnitFromHeader', () => {
      it('extracts unit from parenthetical or suffixed quantity headers', () => {
        expect(gemini.extractUnitFromHeader('Qty (Nos)')).toBe('Nos');
        expect(gemini.extractUnitFromHeader('Quantity in Mtrs')).toBe('Mtr');
        expect(gemini.extractUnitFromHeader('Req Qty [Sets]')).toBe('Set');
        expect(gemini.extractUnitFromHeader('Order Qty / Kg')).toBe('Kg');
        expect(gemini.extractUnitFromHeader('Total Quantity (Pcs)')).toBe('Pcs');
        expect(gemini.extractUnitFromHeader('Bare Quantity Header')).toBeNull();
      });
    });

    describe('extractUnitFromText & normalizeUnit', () => {
      it('normalizes canonical units properly', () => {
        expect(gemini.normalizeUnit('nos')).toBe('Nos');
        expect(gemini.normalizeUnit('(Nos)')).toBe('Nos');
        expect(gemini.normalizeUnit('pcs.')).toBe('Pcs');
        expect(gemini.normalizeUnit('MTRS')).toBe('Mtr');
        expect(gemini.normalizeUnit('kilograms')).toBe('Kg');
        expect(gemini.normalizeUnit('sqft')).toBe('Sq.Ft');
        expect(gemini.normalizeUnit('cum')).toBe('Cu.M');
        expect(gemini.normalizeUnit(null)).toBeNull();
      });

      it('extracts unit from text strings with quantities', () => {
        expect(gemini.extractUnitFromText('10 Nos')).toBe('Nos');
        expect(gemini.extractUnitFromText('500 Mtr')).toBe('Mtr');
        expect(gemini.extractUnitFromText('25 Sets')).toBe('Set');
        expect(gemini.extractUnitFromText('100 Pcs')).toBe('Pcs');
        expect(gemini.extractUnitFromText('50 Kg')).toBe('Kg');
        expect(gemini.extractUnitFromText('Qty: 10 Nos')).toBe('Nos');
        expect(gemini.extractUnitFromText('Just some text')).toBeNull();
      });
    });

    describe('parseValidQuantity enhanced prefix handling', () => {
      it('parses quantity with label prefixes or symbols', () => {
        expect(gemini.parseValidQuantity('Qty: 10')).toBe(10);
        expect(gemini.parseValidQuantity('Quantity: 25.5')).toBe(25.5);
        expect(gemini.parseValidQuantity('Approx 50')).toBe(50);
        expect(gemini.parseValidQuantity('~100')).toBe(100);
        expect(gemini.parseValidQuantity('(15)')).toBe(15);
        expect(gemini.parseValidQuantity('10 Nos')).toBe(10);
      });
    });

    describe('extractSpreadsheetLineItems with header-derived units and combined cells', () => {
      it('extracts unit from header when no separate unit column exists', () => {
        const text = 'SHEET: Items\nItem Description | Qty (Nos)\nCentrifugal Pump | 5\nGate Valve | 10';
        const items = gemini.extractSpreadsheetLineItems(text);
        expect(items).toHaveLength(2);
        expect(items[0].itemName).toBe('Centrifugal Pump');
        expect(items[0].quantity).toBe(5);
        expect(items[0].unit).toBe('Nos');
        expect(items[1].itemName).toBe('Gate Valve');
        expect(items[1].quantity).toBe(10);
        expect(items[1].unit).toBe('Nos');
      });

      it('extracts unit from cell value when no separate unit column exists', () => {
        const text = 'SHEET: Items\nItem Description | Quantity\nCentrifugal Pump | 5 Nos\nElectrical Cable | 500 Mtr';
        const items = gemini.extractSpreadsheetLineItems(text);
        expect(items).toHaveLength(2);
        expect(items[0].quantity).toBe(5);
        expect(items[0].unit).toBe('Nos');
        expect(items[1].quantity).toBe(500);
        expect(items[1].unit).toBe('Mtr');
      });
    });

    describe('toRawLineItems object and swapped array handling', () => {
      it('extracts quantity and unit from object payloads with synonyms', () => {
        const rows = gemini.toRawLineItems({
          items: [
            { item: 'Submersible Pump', qty: '10 Nos', uom: '' },
            { product: 'Armoured Cable', Quantity: 50, Unit: 'Mtr' },
            { description: 'Ball Valve', orderQty: 25, unitOfMeasure: 'Pcs' },
          ],
        });
        expect(rows).toHaveLength(3);
        expect(rows[0].itemName).toBe('Submersible Pump');
        expect(rows[0].quantity).toBe(10);
        expect(rows[0].unit).toBe('Nos');
        expect(rows[1].itemName).toBe('Armoured Cable');
        expect(rows[1].quantity).toBe(50);
        expect(rows[1].unit).toBe('Mtr');
        expect(rows[2].itemName).toBe('Ball Valve');
        expect(rows[2].quantity).toBe(25);
        expect(rows[2].unit).toBe('Pcs');
      });

      it('corrects swapped array positions where quantity and unit are inverted', () => {
        const rows = gemini.toRawLineItems({
          items: [
            ['Gate Valve 2 inch', 'Nos', 10, 'SS316'],
          ],
        });
        expect(rows).toHaveLength(1);
        expect(rows[0].itemName).toBe('Gate Valve 2 inch');
        expect(rows[0].quantity).toBe(10);
        expect(rows[0].unit).toBe('Nos');
      });

      it('exercises all normalizeUnit, extractUnitFromHeader, and extractUnitFromText edge cases', () => {
        expect(gemini.normalizeUnit('12345')).toBeNull();
        expect(gemini.normalizeUnit('a'.repeat(20))).toBeNull();
        expect(gemini.normalizeUnit('')).toBeNull();
        expect(gemini.normalizeUnit('   ')).toBeNull();
        expect(gemini.normalizeUnit(undefined)).toBeNull();
        expect(gemini.normalizeUnit('custom-unit')).toBe('custom-unit');

        expect(gemini.extractUnitFromHeader(null)).toBeNull();
        expect(gemini.extractUnitFromHeader(123)).toBeNull();
        expect(gemini.extractUnitFromHeader('')).toBeNull();
        expect(gemini.extractUnitFromHeader('Quantity in Meters')).toBe('Mtr');
        expect(gemini.extractUnitFromHeader('Req [Sets]')).toBe('Set');

        expect(gemini.extractUnitFromText(null)).toBeNull();
        expect(gemini.extractUnitFromText(123)).toBeNull();
        expect(gemini.extractUnitFromText('')).toBeNull();
        expect(gemini.extractUnitFromText('10-Nos')).toBe('Nos');
        expect(gemini.extractUnitFromText('50(Pcs)')).toBe('Pcs');
      });

      it('exercises all toRawLineItems fallback branches for object items and arrays', () => {
        const rows = gemini.toRawLineItems({
          items: [
            { item: 'Centrifugal Pump', qty: 'Nos', unit: 15 },
            { item: 'Gate Valve (20 Nos)', qty: 20 },
            { item: 'Electrical Wire', qty: 100, technicalSpecs: 'Coil 100 Mtr' },
            { item: 'Industrial Pipe', qty: 50, specs: 'Grade 50 Mtr' },
            { item: 'Induction Motor', qty: 2, unit: 'Sets', make: 'ABB', price: 1000, amount: 2000 },
            { item: 'Transformer', qty: 1, unit: 'Units', manufacturer: 'BHEL', rate: 5000, total: 5000 },
            ['Control Cable', 200, '', 'Armoured 200 Mtr'],
            ['Butterfly Valve 4 inch (10 Pcs)', 10, ''],
          ],
        });
        expect(rows).toHaveLength(8);
        expect(rows[0].quantity).toBe(15);
        expect(rows[0].unit).toBe('Nos');
        expect(rows[1].unit).toBe('Nos');
        expect(rows[2].unit).toBe('Mtr');
        expect(rows[3].unit).toBe('Mtr');
        expect(rows[4].brand).toBe('ABB');
        expect(rows[4].unitPrice).toBe(1000);
        expect(rows[4].totalPrice).toBe(2000);
        expect(rows[5].brand).toBe('BHEL');
        expect(rows[5].unitPrice).toBe(5000);
        expect(rows[5].totalPrice).toBe(5000);
        expect(rows[6].unit).toBe('Mtr');
        expect(rows[7].unit).toBe('Pcs');
      });

      it('defaults unit to Nos when item has quantity but no unit is stated', () => {
        const rows = gemini.toRawLineItems({
          items: [
            ['Business Laptops', 20, '', 'Intel Core i5, 16GB RAM and 512GB SSD'],
            { item: 'Ergonomic Office Chair', qty: 15 },
          ],
        });
        expect(rows).toHaveLength(2);
        expect(rows[0].itemName).toBe('Business Laptops');
        expect(rows[0].quantity).toBe(20);
        expect(rows[0].unit).toBe('Nos');
        expect(rows[1].itemName).toBe('Ergonomic Office Chair');
        expect(rows[1].quantity).toBe(15);
        expect(rows[1].unit).toBe('Nos');
      });

      it('exercises extractSpreadsheetLineItems fallback unit from itemName and spec', () => {
        const text = 'SHEET: Items\nItem Description | Technical Specifications | Quantity\nCentrifugal Pump 10 Nos | Standard | 10\nGate Valve | High grade 5 Pcs | 5';
        const items = gemini.extractSpreadsheetLineItems(text);
        expect(items).toHaveLength(2);
        expect(items[0].unit).toBe('Nos');
        expect(items[1].unit).toBe('Pcs');
      });
    });
  });
});
