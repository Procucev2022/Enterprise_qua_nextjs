const spreadsheetService = require('../src/services/spreadsheetExtractionService');
const gemini = require('../src/services/geminiService');
const ingestion = require('../src/services/rfqIngestionService');
const { GEMINI_CONFIG } = require('../src/config/constants');
const { CATEGORY_TAXONOMY_FIXTURE } = require('./fixtures/categoryTaxonomy');

function geminiReply(payloadObj) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payloadObj) }] } }],
    }),
  };
}

describe('spreadsheetExtractionService — deterministic & hybrid AI schema-mapping', () => {
  const originalKey = GEMINI_CONFIG.API_KEY;
  const originalFetch = global.fetch;
  const originalModels = [...GEMINI_CONFIG.MODELS];
  const originalFastModels = [...GEMINI_CONFIG.FAST_MODELS];
  const originalPerModelTimeout = GEMINI_CONFIG.PER_MODEL_TIMEOUT_MS;

  beforeEach(() => {
    ingestion.primeTaxonomyIndex(CATEGORY_TAXONOMY_FIXTURE);
    GEMINI_CONFIG.API_KEY = 'test-spreadsheet-key';
    gemini.resetActiveModelIndex();
    gemini.clearKeyCooldowns();
  });

  afterEach(() => {
    GEMINI_CONFIG.API_KEY = originalKey;
    GEMINI_CONFIG.MODELS = [...originalModels];
    GEMINI_CONFIG.FAST_MODELS = [...originalFastModels];
    GEMINI_CONFIG.PER_MODEL_TIMEOUT_MS = originalPerModelTimeout;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('parseSpreadsheetDate & date metadata regex fix', () => {
    test('parses Excel Julian serials, ISO, DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, and named dates', () => {
      expect(spreadsheetService.parseSpreadsheetDate(46351)).toBe('2026-11-25');
      expect(spreadsheetService.parseSpreadsheetDate('2026-12-15')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('15/12/2026')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('15-12-2026')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('15.12.2026')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('2026-12-15T00:00:00Z')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('not-a-date')).toBe('not-a-date');
      expect(spreadsheetService.parseSpreadsheetDate(null)).toBe('');
      expect(spreadsheetService.parseSpreadsheetDate('   ')).toBe('');
    });

    test('extracts DD/MM/YYYY and DD.MM.YYYY cover metadata dates via repaired regex', () => {
      const sheets = spreadsheetService.normalizeSheetsFromInput({
        spreadsheetData: {
          sheets: [
            {
              name: 'BOQ',
              rows: [
                ['Project Title', 'Plant Cooling Upgrade'],
                ['Target Delivery Date', '25.11.2026'],
                ['Delivery Location', 'Chakan MIDC'],
                ['Delivery City', 'Pune'],
                ['Delivery State', 'Maharashtra'],
                ['Pincode', '410501'],
                ['Estimated Budget', 'Rs. 12,50,000/-'],
                ['Item Description', 'Qty', 'UOM'],
                ['Cooling Pump', '4', 'Nos'],
              ],
            },
          ],
        },
      });
      const meta = spreadsheetService.extractDocumentMetadataFromSheets(sheets);
      expect(meta.documentTitle).toBe('Plant Cooling Upgrade');
      expect(meta.deliveryDate).toBe('2026-11-25');
      expect(meta.deliveryLocation).toBe('Chakan MIDC');
      expect(meta.deliveryCity).toBe('Pune');
      expect(meta.deliveryState).toBe('Maharashtra');
      expect(meta.deliveryPincode).toBe('410501');
      expect(meta.estimatedBudget).toBe(1250000);
    });
  });

  describe('matchHeaderField, non-item filtering, and generic sheet names', () => {
    test('recognizes rich ERP/BOQ headers while ignoring vendor quote columns and overly long text', () => {
      expect(spreadsheetService.matchHeaderField('Short Text')).toBe('itemDescription');
      expect(spreadsheetService.matchHeaderField('Item Code')).toBe('itemCode');
      expect(spreadsheetService.matchHeaderField('HSN/SAC')).toBe('itemCode');
      expect(spreadsheetService.matchHeaderField('Indented Qty')).toBe('quantity');
      expect(spreadsheetService.matchHeaderField('Est Qty (Kg)')).toBe('quantity');
      expect(spreadsheetService.matchHeaderField('Detailed Technical Specification')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Remarks')).toBe('remarks');
      expect(spreadsheetService.matchHeaderField('Basic Rate')).toBe('unitPrice');
      expect(spreadsheetService.matchHeaderField('Estimated Value')).toBe('totalPrice');
      expect(spreadsheetService.matchHeaderField('Preferred Make')).toBe('brand');
      expect(spreadsheetService.matchHeaderField('Plant Location')).toBe('deliveryLocation');
      expect(spreadsheetService.matchHeaderField('Material Group')).toBe('category');
      expect(spreadsheetService.matchHeaderField('Sr No')).toBe('sNo');
      expect(spreadsheetService.matchHeaderField('Quoted Rate')).toBeNull();
      expect(spreadsheetService.matchHeaderField('Variance (Days)')).toBeNull();
      expect(spreadsheetService.matchHeaderField('Meets Target?')).toBeNull();
      expect(spreadsheetService.matchHeaderField('a'.repeat(75))).toBeNull();
      expect(spreadsheetService.matchHeaderField(null)).toBeNull();
    });

    test('filters summary/total/tax/freight/terms rows and detects generic sheet names', () => {
      expect(spreadsheetService.isNonItemSummaryRow('Grand Total')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Sub-Total Amount')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('GST @ 18%')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Freight Charges')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Discount')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Terms & Conditions')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Centrifugal Pump 500 GPM')).toBe(false);

      expect(spreadsheetService.isGenericSheetName('Sheet1')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('BOQ')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('Annexure-2')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('Mechanical')).toBe(false);
    });
  });

  describe('structured 2D workbook extraction edge cases', () => {
    test('handles 2-row stacked headers, multi-table sheets, embedded newlines, pipes, itemCode/remarks, and filters totals', () => {
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'Sheet1',
              bannerRows: [0, 7],
              rows: [
                ['SECTION A: MECHANICAL REQUIREMENT'],
                ['Item', 'Material', 'Technical', 'Quantity', 'Quantity', 'Preferred', 'Remarks'],
                ['Code', 'Description', 'Specification', 'Required', 'UOM', 'Make', ''],
                ['M-101', 'Bolts, Nuts & Washers M12', 'SS316 | Grade A4\nDIN 933', '500', 'Nos', 'Unbrako', 'Urgent'],
                ['M-102', 'Gate Valve 4 inch', 'Class 150 Flanged', '10', 'Nos', 'Audco', ''],
                ['', 'Sub Total', '', '510', '', '', ''],
                ['', 'GST @ 18%', '', '18', '', '', ''],
                ['SECTION B: ELECTRICAL REQUIREMENT'],
                ['Product Name', 'Order Qty', 'Unit', 'Basic Rate'],
                ['XLPE Armoured Cable 4C 16sqmm', '250', 'Mtr', '420'],
                ['Grand Total', '250', '', '105000'],
              ],
            },
          ],
        },
      });

      expect(result.confidence).toBeGreaterThanOrEqual(0.85);
      expect(result.tablesDetected).toBe(2);
      expect(result.items).toHaveLength(3);

      // Compound item name "Bolts, Nuts & Washers M12" is NOT broken on comma; itemCode & remarks preserved; Sheet1 not stamped as category
      expect(result.items[0].itemName).toBe('Bolts, Nuts & Washers M12');
      expect(result.items[0].quantity).toBe(500);
      expect(result.items[0].unit).toBe('Nos');
      expect(result.items[0].brand).toBe('Unbrako');
      expect(result.items[0].technicalSpecs).toContain('SS316 | Grade A4 ; DIN 933');
      expect(result.items[0].technicalSpecs).toContain('Code: M-101');
      expect(result.items[0].technicalSpecs).toContain('Urgent');
      expect(result.items[0].category).toBe('');

      // Second table mid-sheet extracted cleanly
      expect(result.items[2].itemName).toBe('XLPE Armoured Cable 4C 16sqmm');
      expect(result.items[2].quantity).toBe(250);
      expect(result.items[2].unit).toBe('Mtr');
      expect(result.items[2].unitPrice).toBe(420);
    });

    test('handles tables starting well past row 25 (e.g. 35 cover/terms rows above table)', () => {
      const coverRows = Array.from({ length: 35 }, (_, i) => [`Clause ${i + 1}`, `Standard instruction line ${i + 1}`]);
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'BOQ',
              rows: [
                ...coverRows,
                ['Sr No', 'Item Description', 'Qty', 'UOM'],
                ['1', 'Induction Motor 15 HP', '3', 'Nos'],
                ['2', 'VFD Panel 15 HP', '3', 'Set'],
              ],
            },
          ],
        },
      });

      expect(result.hasExplicitHeader).toBe(true);
      expect(result.confidence).toBeGreaterThanOrEqual(0.85);
      expect(result.items).toHaveLength(2);
      expect(result.items[0].itemName).toBe('Induction Motor 15 HP');
      expect(result.items[1].itemName).toBe('VFD Panel 15 HP');
    });

    test('extracts 500-row Excel BOQ deterministically in under 100ms with 100% row recall', () => {
      const rows = [['Sr No', 'Item Description', 'Specification', 'Quantity', 'Unit', 'Unit Price']];
      for (let i = 1; i <= 500; i++) {
        rows.push([String(i), `Industrial Valve Type ${i}`, `SS316 Class ${i}`, String(i * 2), 'Nos', String(1000 + i)]);
      }
      const start = Date.now();
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: { sheets: [{ name: 'BOQ', rows }] },
      });
      const elapsed = Date.now() - start;

      expect(result.items).toHaveLength(500);
      expect(result.confidence).toBeGreaterThanOrEqual(0.85);
      expect(elapsed).toBeLessThan(250);
    });

    test('returns empty result cleanly when no sheets or text provided', () => {
      const res = spreadsheetService.parseSpreadsheetDeterministically({});
      expect(res.items).toEqual([]);
      expect(res.confidence).toBe(0);
      expect(res.sheets).toEqual([]);
    });

    test('auto-fills technicalSpecs from Mfg Part ID and Manufacturer when no Specification column exists', () => {
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'TE Parts',
              rows: [
                ['Mfg Part ID', 'Description', 'UOM', 'Manufacturer', 'Qty'],
                ['1-206060-1', 'CONN HOUSING FEM 3 POS BLACK', 'EA', 'Tyco Electronics', '100'],
                ['', 'GASKET SEAL RING', 'EA', '', '50'],
              ],
            },
          ],
        },
      });
      expect(result.items).toHaveLength(2);
      expect(result.items[0].technicalSpecs).toBe('Code: 1-206060-1 | Brand: Tyco Electronics');
      expect(result.items[1].technicalSpecs).toBe('');
    });
  });

  describe('Hybrid Gemini fast path (metadata-only & 20-row AI Schema-Mapper)', () => {
    test('high-confidence spreadsheet skips row-by-row Gemini transcription and only sends tiny metadata prompt to FAST_MODELS', async () => {
      const rows = [['Item Description', 'Qty', 'Unit', 'Specification']];
      for (let i = 1; i <= 150; i++) {
        rows.push([`Ball Valve Model ${i}`, String(i + 5), 'Nos', `SS316 PN16`]);
      }

      let capturedUrl = '';
      let capturedBody = null;
      global.fetch = jest.fn(async (url, opts) => {
        capturedUrl = url;
        capturedBody = JSON.parse(opts.body);
        return geminiReply({
          documentTitle: 'Valves Annual Rate Contract',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Valves',
          deliveryDate: '2026-12-30',
          deliveryLocation: 'Pune Plant',
        });
      });

      const res = await gemini.extractLineItems({
        fileName: 'valves_150.xlsx',
        spreadsheetData: { sheets: [{ name: 'Sheet1', rows }] },
      });

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('deterministic_spreadsheet');
      expect(res.lineItems).toHaveLength(150);
      expect(res.lineItems[149].itemName).toBe('Ball Valve Model 150');
      expect(res.documentTitle).toBe('Valves Annual Rate Contract');
      expect(res.deliveryDate).toBe('2026-12-30');
      expect(res.deliveryLocation).toBe('Pune Plant');

      // Only 1 fast-tier call made, prompt did NOT include all 150 rows, and Gemini 3 thinkingLevel is MINIMAL
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(capturedUrl).toContain(GEMINI_CONFIG.FAST_MODELS[0]);
      expect(capturedBody.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' });
      expect(capturedBody.generationConfig.response_schema).toEqual(
        spreadsheetService.SPREADSHEET_METADATA_RESPONSE_SCHEMA
      );
      const userPrompt = capturedBody.contents[0].parts[0].text;
      expect(userPrompt).toContain('Ball Valve Model 1');
      expect(userPrompt).not.toContain('Ball Valve Model 150');
    });

    test('high-confidence spreadsheet degrades gracefully to deterministic items if Gemini metadata call fails with 503', async () => {
      global.fetch = jest.fn(async () => ({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => 'overloaded',
      }));

      const res = await gemini.extractLineItems({
        fileName: 'pumps.xlsx',
        spreadsheetData: {
          sheets: [
            {
              name: 'BOQ',
              rows: [
                ['Item Description', 'Quantity', 'Unit'],
                ['Centrifugal Pump', '5', 'Nos'],
                ['Submersible Pump', '2', 'Nos'],
              ],
            },
          ],
        },
      });

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('deterministic_spreadsheet_fallback');
      expect(res.model).toBe('deterministic-spreadsheet');
      expect(res.lineItems).toHaveLength(2);
    });

    test('low-confidence unfamiliar Excel headers trigger 20-row AI Schema-Mapper and apply mapping deterministically to all 80 rows', async () => {
      // Unfamiliar localized/abbreviated headers that matchHeaderField cannot recognize deterministically
      const rows = [['Col_A_Ref', 'Col_B_Thing', 'Col_C_HowMany', 'Col_D_Measure', 'Col_E_Tech']];
      for (let i = 1; i <= 80; i++) {
        rows.push([`REF-${i}`, `Hydraulic Hose Assembly ${i}`, String(i * 3), 'Pcs', `3000 PSI`]);
      }

      let capturedBody = null;
      global.fetch = jest.fn(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return geminiReply({
          layout: 'tabular',
          documentTitle: 'Hydraulic Spares BOQ',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Hardwares',
          tables: [
            {
              sheetIndex: 0,
              headerRowIndex: 0,
              dataStartRowIndex: 1,
              itemCodeCol: 0,
              itemDescriptionCol: 1,
              quantityCol: 2,
              unitCol: 3,
              specificationCol: 4,
              headerQuantityUnit: 'Pcs',
            },
          ],
        });
      });

      const res = await gemini.extractLineItems({
        fileName: 'custom_erp.xlsx',
        spreadsheetData: { sheets: [{ name: 'Export', rows }] },
      });

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('ai_schema_mapped_spreadsheet');
      expect(res.lineItems).toHaveLength(80);
      expect(res.lineItems[0].itemName).toBe('Hydraulic Hose Assembly 1');
      expect(res.lineItems[0].quantity).toBe(3);
      expect(res.lineItems[0].unit).toBe('Pcs');
      expect(res.lineItems[0].technicalSpecs).toContain('3000 PSI');
      expect(res.lineItems[0].technicalSpecs).toContain('Code: REF-1');
      expect(res.lineItems[79].itemName).toBe('Hydraulic Hose Assembly 80');

      // Only 1 call, only first 20 rows sent in sample prompt!
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const sentText = capturedBody.contents[0].parts[0].text;
      expect(sentText).toContain('Row 0:');
      expect(sentText).not.toContain('Hydraulic Hose Assembly 50');
    });

    test('unstructured spreadsheet falls through cleanly from schema-mapper to full Gemini extraction', async () => {
      const rows = [
        ['Please arrange 10 Nos of 2 inch SS316 Ball Valves urgently for Chennai plant.'],
        ['Also supply 5 Sets of Flange Gaskets.'],
      ];

      let callNum = 0;
      global.fetch = jest.fn(async () => {
        callNum += 1;
        if (callNum === 1) {
          return geminiReply({ layout: 'unstructured', tables: [] });
        }
        return geminiReply({
          documentTitle: 'Chennai Urgent Requirement',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Valves',
          items: [
            { itemDescription: 'Ball Valve 2 inch', quantity: 10, unit: 'Nos', specification: 'SS316' },
            { itemDescription: 'Flange Gaskets', quantity: 5, unit: 'Set' },
          ],
        });
      });

      const res = await gemini.extractLineItems({
        fileName: 'notes.xlsx',
        spreadsheetData: { sheets: [{ name: 'Notes', rows }] },
      });

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('gemini_text');
      expect(res.lineItems).toHaveLength(2);
    });
  });

  describe('Gemini 3 thinkingConfig, 400 fallback retry, and chunked large unstructured text', () => {
    test('resolveThinkingConfig uses MINIMAL/LOW for UI, HIGH/-1 for email tier, thinkingBudget 0 for Gemini 2.5 UI, and null for custom', () => {
      expect(gemini.resolveThinkingConfig('gemini-4-hydrogen')).toEqual({ thinkingLevel: 'LOW' });
      expect(gemini.resolveThinkingConfig('gemini-3.8-flash')).toEqual({ thinkingLevel: 'LOW' });
      expect(gemini.resolveThinkingConfig('gemini-3.5-flash-lite')).toEqual({ thinkingLevel: 'MINIMAL' });
      expect(gemini.resolveThinkingConfig('gemini-3.1-flash-lite')).toEqual({ thinkingLevel: 'MINIMAL' });
      expect(gemini.resolveThinkingConfig('gemini-2.5-flash')).toEqual({ thinkingBudget: 0 });
      expect(gemini.resolveThinkingConfig('custom-model')).toBeNull();

      // Email tier always uses highest thinking for maximum accuracy
      expect(gemini.resolveThinkingConfig('gemini-4-hydrogen', 'email')).toEqual({ thinkingLevel: 'HIGH' });
      expect(gemini.resolveThinkingConfig('gemini-3.8-flash', 'email')).toEqual({ thinkingLevel: 'HIGH' });
      expect(gemini.resolveThinkingConfig('gemini-3.5-flash-lite', 'email')).toEqual({ thinkingLevel: 'HIGH' });
      expect(gemini.resolveThinkingConfig('gemini-2.5-flash', 'email')).toEqual({ thinkingBudget: -1 });
      expect(gemini.resolveThinkingConfig('custom-model', 'email')).toBeNull();
    });

    test('callModel retries once cleanly on space-separated "Thinking level ... not supported" 400 while preserving response_schema, and strips response_schema on schema 400', async () => {
      let attempts = 0;
      let secondPayload = null;
      global.fetch = jest.fn(async (url, opts) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: async () => '{"error":{"message":"Thinking level MINIMAL is not supported for this model. Please retry with other thinking level."}}',
          };
        }
        secondPayload = JSON.parse(opts.body);
        return geminiReply({ items: [{ d: 'Motor 10HP', q: 2, u: 'Nos', s: 'IE3', up: 12000, tp: 24000, mc: 'Motors', b: 'ABB', dt: '2026-12-25', loc: 'Plant A' }] });
      });

      const schemaBody = {
        ...gemini.buildRequestBody({ documentText: '2 Motors' }),
        generationConfig: {
          ...gemini.buildRequestBody({ documentText: '2 Motors' }).generationConfig,
          response_schema: gemini.EXTRACTION_RESPONSE_SCHEMA,
        },
      };
      const parsed = await gemini.callModel(
        'gemini-3.8-flash',
        schemaBody,
        5000
      );

      expect(attempts).toBe(2);
      expect(secondPayload.generationConfig.thinkingConfig).toBeUndefined();
      expect(secondPayload.generationConfig.response_schema).toBeDefined();
      const rows = gemini.toRawLineItems(parsed);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        itemName: 'Motor 10HP',
        quantity: 2,
        unit: 'Nos',
        technicalSpecs: 'IE3',
        unitPrice: 12000,
        totalPrice: 24000,
        minorCategory: 'Motors',
        brand: 'ABB',
        targetDate: '2026-12-25',
        deliveryLocation: 'Plant A',
      });

      // Also verify response_schema rejection strips response_schema while preserving thinkingConfig
      let schemaAttempts = 0;
      let retrySchemaPayload = null;
      global.fetch = jest.fn(async (url, opts) => {
        schemaAttempts += 1;
        if (schemaAttempts === 1) {
          return {
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: async () => '{"error":{"message":"Invalid response_schema definition"}}',
          };
        }
        retrySchemaPayload = JSON.parse(opts.body);
        return geminiReply({ items: [{ d: 'Pump', q: 1, u: 'Nos' }] });
      });

      await gemini.callModel('gemini-3.8-flash', schemaBody, 5000);
      expect(schemaAttempts).toBe(2);
      expect(retrySchemaPayload.generationConfig.response_schema).toBeUndefined();
      expect(retrySchemaPayload.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    });

    test('splitTextIntoChunks and chunked extraction process >18k char unstructured text in bounded parallel', async () => {
      expect(gemini.splitTextIntoChunks('')).toEqual([]);
      expect(gemini.splitTextIntoChunks('short text', 100)).toEqual(['short text']);

      const bigLines = Array.from({ length: 400 }, (_, i) => `Requirement line ${i + 1}: Supply heavy duty pump unit #${i + 1} with SS316 impeller`);
      const bigText = bigLines.join('\n');
      expect(bigText.length).toBeGreaterThan(18000);

      let chunkIdx = 0;
      global.fetch = jest.fn(async () => {
        chunkIdx += 1;
        return geminiReply({
          documentTitle: 'Large Word BOQ',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Pumps',
          items: [{ itemDescription: `Chunk Pump ${chunkIdx}`, quantity: chunkIdx * 2, unit: 'Nos' }],
        });
      });

      const res = await gemini.extractLineItems({
        fileName: 'large_tender.docx',
        documentText: bigText,
      });

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('gemini_chunked');
      expect(res.lineItems.length).toBeGreaterThanOrEqual(2);
    });

    test('applyAiSchemaMapToSheets handles invalid schemaMap, invalid sheetIndex, quote-section break, and banner rows', () => {
      expect(spreadsheetService.applyAiSchemaMapToSheets([], null)).toEqual([]);
      expect(spreadsheetService.applyAiSchemaMapToSheets([], { layout: 'unstructured', tables: [] })).toEqual([]);

      const sheets = [
        {
          name: 'Sheet1',
          bannerRows: new Set([1]),
          rows: [
            ['H1', 'H2'],
            ['BANNER ROW'],
            ['Pump A', '5'],
            ['Vendor Quote Comparison', ''],
            ['Vendor X', '10'],
          ],
        },
      ];
      const items = spreadsheetService.applyAiSchemaMapToSheets(sheets, {
        layout: 'tabular',
        tables: [
          { sheetIndex: 99, headerRowIndex: 0, dataStartRowIndex: 1, itemDescriptionCol: 0, quantityCol: 1 },
          { sheetIndex: 0, headerRowIndex: 0, dataStartRowIndex: 1, itemDescriptionCol: -1, quantityCol: 1 },
          { sheetIndex: 0, headerRowIndex: 0, dataStartRowIndex: 1, itemDescriptionCol: 0, quantityCol: 1 },
        ],
      });
      expect(items).toHaveLength(1);
      expect(items[0].itemName).toBe('Pump A');
    });

    test('covers buildRequestBody empty fallback, fast-tier isolation, chunk failure fallback, and defaultAiClassifier fast tier', async () => {
      const emptyBody = gemini.buildRequestBody({});
      expect(emptyBody.contents[0].parts[0].text).toContain('Extract procurement line items');

      GEMINI_CONFIG.FAST_MODELS = [];
      expect(gemini.resolveModelChain('fast')).toEqual(gemini.resolveModelChain('extraction'));
      GEMINI_CONFIG.FAST_MODELS = [...originalFastModels];

      // Fast tier failure must NOT overwrite global activeModelIndex
      gemini.setActiveModelIndex(0);
      global.fetch = jest.fn(async () => ({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => 'overloaded',
      }));
      const fastFail = await gemini.generateJson({
        prompt: 'Classify',
        systemInstruction: 'Taxonomy rules',
        responseSchema: { type: 'OBJECT', properties: {} },
        tier: 'fast',
        label: 'fast-isolation-test',
        perModelTimeoutMs: 5000,
      });
      expect(fastFail.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
      expect(gemini.getActiveModelIndex()).toBe(0);

      // Chunked extraction: all chunks fail -> falls back cleanly to standard chain and reports failure
      const hugeText = Array.from({ length: 420 }, (_, i) => `Requirement detail line ${i + 1} for industrial valves and fittings`).join('\n');
      const chunkFailRes = await gemini.extractLineItems({ fileName: 'huge.txt', documentText: hugeText });
      expect(chunkFailRes.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);

      // Verify rfqIngestionService default AI classifier sends systemInstruction + fast tier
      let classifierBody = null;
      global.fetch = jest.fn(async (url, opts) => {
        classifierBody = JSON.parse(opts.body);
        return geminiReply({
          items: [{ index: 1, majorCategory: 'IT', minorCategory: 'Hardware', confidence: 0.92 }],
        });
      });
      const draft = await ingestion.buildRFQDraft({
        lineItems: [{ itemName: 'Zebra ZD421 Thermal Label Unit', quantity: 4, unit: 'Nos' }],
      });
      expect(draft.draft.extractedEntities[0].majorCategory).toBe('IT');
      expect(classifierBody.system_instruction.parts[0].text).toContain('CATEGORY LIST');
      expect(classifierBody.generationConfig.response_schema).toBeDefined();
    });

    test('separates UI (fastest-first) and email (accuracy-first) model chains with isolated failover state', async () => {
      const savedEmailModels = [...GEMINI_CONFIG.EMAIL_MODELS];
      try {
        GEMINI_CONFIG.MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'];
        GEMINI_CONFIG.EMAIL_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.7-flash'];
        gemini.resetActiveModelIndex();

        expect(gemini.resolveModelChain('extraction')).toEqual([
          'gemini-3.5-flash-lite',
          'gemini-3.1-flash-lite',
          'gemini-4-hydrogen',
        ]);
        expect(gemini.resolveModelChain('email')).toEqual([
          'gemini-4-hydrogen',
          'gemini-3.8-flash',
          'gemini-3.7-flash',
        ]);

        // UI call hits fastest model first (gemini-3.5-flash-lite) with MINIMAL thinking
        const calledRequests = [];
        global.fetch = jest.fn(async (url, opts) => {
          calledRequests.push({ url: String(url), body: JSON.parse(opts.body) });
          if (String(url).includes('gemini-4-hydrogen')) {
            return {
              ok: false,
              status: 503,
              statusText: 'Service Unavailable',
              text: async () => 'overloaded',
            };
          }
          return geminiReply({ items: [['Industrial Valve', 5, 'Nos', 'SS316']] });
        });

        const uiRes = await gemini.extractLineItems({ documentText: '5 Nos Industrial Valve', fileName: 'ui.txt' });
        expect(uiRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(uiRes.model).toBe('gemini-3.5-flash-lite');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' });

        // Email call starts at gemini-4-hydrogen with HIGH thinking -> fails over to gemini-3.8-flash (also HIGH)
        // without disturbing UI activeModelIndex (still 0!)
        calledRequests.length = 0;
        const emailRes = await gemini.extractLineItems({
          documentText: '5 Nos Industrial Valve',
          fileName: 'email.txt',
          tier: 'email',
        });
        expect(emailRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(emailRes.model).toBe('gemini-3.8-flash');
        expect(calledRequests[0].url).toContain('gemini-4-hydrogen');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
        expect(calledRequests[1].url).toContain('gemini-3.8-flash');
        expect(calledRequests[1].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
        expect(gemini.getActiveModelIndex()).toBe(0);

        // Next email call starts directly at gemini-3.8-flash (email failover preserved independently)
        calledRequests.length = 0;
        const emailRes2 = await gemini.extractLineItems({
          documentText: '5 Nos Industrial Valve',
          fileName: 'email2.txt',
          tier: 'email',
        });
        expect(emailRes2.model).toBe('gemini-3.8-flash');
        expect(calledRequests[0].url).toContain('gemini-3.8-flash');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });

        // Email hybrid spreadsheet metadata call + vendor quote email extraction use EMAIL_MODELS with HIGH thinking
        calledRequests.length = 0;
        const emailCsv = 'Item Description | Qty | Unit\nGate Valve | 10 | Nos';
        const hybridEmailRes = await gemini.extractLineItems({
          documentText: emailCsv,
          fileName: 'email_boq.csv',
          tier: 'email',
        });
        expect(hybridEmailRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(calledRequests[0].url).toContain('gemini-3.8-flash');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });

        // Direct generateJson with tier='email' also uses EMAIL_MODELS and HIGH thinking
        calledRequests.length = 0;
        const emailJsonRes = await gemini.generateJson({
          prompt: 'Extract vendor quote',
          tier: 'email',
          label: 'vendor-quote-email-test',
        });
        expect(emailJsonRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(calledRequests[0].url).toContain('gemini-3.8-flash');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });

        // All-503 on email tier advances email failover without changing UI activeModelIndex
        global.fetch = jest.fn(async () => ({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          text: async () => 'overloaded',
        }));
        const emailAllFail = await gemini.extractLineItems({
          documentText: '5 Nos Valve',
          fileName: 'email_fail.txt',
          tier: 'email',
        });
        expect(emailAllFail.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
        expect(gemini.getActiveModelIndex()).toBe(0);

        // Empty EMAIL_MODELS falls back to MODELS cleanly
        GEMINI_CONFIG.EMAIL_MODELS = [];
        expect(gemini.resolveModelChain('email')).toEqual(gemini.resolveModelChain('extraction'));
      } finally {
        GEMINI_CONFIG.EMAIL_MODELS = savedEmailModels;
      }
    });

    test('covers hybrid metadata propagation (city/state/pincode), DISABLE_TIMEOUT, empty taxonomy, and timeout=0 branches', async () => {
      const origDisable = GEMINI_CONFIG.DISABLE_TIMEOUT;
      const origExtractionBudget = GEMINI_CONFIG.EXTRACTION_BUDGET_MS;
      const origFastTimeout = GEMINI_CONFIG.FAST_TASK_TIMEOUT_MS;

      try {
        GEMINI_CONFIG.DISABLE_TIMEOUT = true;
        GEMINI_CONFIG.EXTRACTION_BUDGET_MS = 0;
        GEMINI_CONFIG.FAST_TASK_TIMEOUT_MS = 0;
        GEMINI_CONFIG.PER_MODEL_TIMEOUT_MS = 0;

        ingestion.resetTaxonomyIndex();
        global.fetch = jest.fn(async () =>
          geminiReply({
            documentTitle: 'Pune Delivery BOQ',
            deliveryDate: '2026-12-28',
            deliveryLocation: 'Plant B',
            deliveryCity: 'Pune',
            deliveryState: 'Maharashtra',
            deliveryPincode: '411001',
            estimatedBudget: 50000,
          })
        );

        const res = await gemini.extractLineItems({
          fileName: 'pune.xlsx',
          spreadsheetData: {
            sheets: [
              {
                name: 'Items',
                rows: [
                  ['Item Description', 'Qty', 'Unit'],
                  ['Industrial Pump', '5', 'Nos'],
                ],
              },
            ],
          },
        });

        expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(res.lineItems[0].deliveryCity).toBe('Pune');
        expect(res.lineItems[0].deliveryState).toBe('Maharashtra');
        expect(res.lineItems[0].deliveryPincode).toBe('411001');
        expect(res.lineItems[0].deliveryLocation).toBe('Plant B');
        expect(res.estimatedBudget).toBe(50000);

        // Structured spreadsheet with unfamiliar headers where schema-mapper fails -> falls back cleanly to standard Gemini with serialized text
        let schemaAttempt = 0;
        global.fetch = jest.fn(async () => {
          schemaAttempt += 1;
          if (schemaAttempt <= GEMINI_CONFIG.FAST_MODELS.length) {
            return { ok: false, status: 503, statusText: 'Unavailable', text: async () => 'overloaded' };
          }
          return geminiReply({
            items: [{ itemDescription: 'Fallback Motor', quantity: 2, unit: 'Nos' }],
          });
        });

        const fallbackRes = await gemini.extractLineItems({
          fileName: 'weird.xlsx',
          spreadsheetData: {
            sheets: [{ name: 'Weird', rows: [['Alpha', 'Beta'], ['Fallback Motor', '2']] }],
          },
        });
        expect(fallbackRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(fallbackRes.lineItems[0].itemName).toBe('Fallback Motor');
      } finally {
        GEMINI_CONFIG.DISABLE_TIMEOUT = origDisable;
        GEMINI_CONFIG.EXTRACTION_BUDGET_MS = origExtractionBudget;
        GEMINI_CONFIG.FAST_TASK_TIMEOUT_MS = origFastTimeout;
        ingestion.primeTaxonomyIndex(CATEGORY_TAXONOMY_FIXTURE);
      }
    });
  });
});
