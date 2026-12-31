/**
 * Unit tests for PDF Extraction & Multi-Page Batching Service + Gemini PDF fast-track paths.
 *
 * Verifies:
 *  - Coordinate-aware digital PDF 2D table reconstruction (unpdf)
 *  - Tight-gap column anchor splitting & repeated page-header zero-loss handling
 *  - Digital text quality gating (scanned/garbled rejection vs clean text acceptance)
 *  - Multi-page PDF splitting via pdf-lib (including maxBatches cap & error fallbacks)
 *  - Gemini extractLineItems PDF pipelines:
 *      1) gemini_pdf_table (digital columnar BOQ rows read by Gemini in header-repeating batches)
 *      2) gemini_multimodal (tables without recognisable headers, read from the PDF itself)
 *      3) gemini_pdf_text_chunked (long non-tabular digital PDF)
 *      4) gemini_pdf_batched (scanned/image multi-page PDF with parallel 4-page batches,
 *         503 failover propagation, empty cover/T&C batch handling, retry-once, NO_ITEMS_FOUND)
 */

const { PDFDocument, StandardFonts } = require('pdf-lib');
const pdfBatchService = require('../src/services/pdfBatchService');
const gemini = require('../src/services/geminiService');
const ingestion = require('../src/services/rfqIngestionService');
const { GEMINI_CONFIG } = require('../src/config/constants');
const { CATEGORY_TAXONOMY_FIXTURE: taxonomy } = require('./fixtures/categoryTaxonomy');

async function createColumnarPdf(itemCount = 60, options = {}) {
  const { unfamiliarHeaders = false } = options;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  let page = doc.addPage([595, 842]);
  page.drawText('REQUEST FOR QUOTATION - INDUSTRIAL SPARES', { x: 30, y: 805, size: 12, font });
  page.drawText('Delivery Location: Pune Plant, Maharashtra 411001', { x: 30, y: 785, size: 9, font });
  page.drawText('Target Delivery Date: 2026-12-30', { x: 30, y: 770, size: 9, font });

  const drawHeader = (pg, y) => {
    const labels = unfamiliarHeaders
      ? ['Idx', 'RefTag', 'ZzzAlpha', 'ZzzBeta', 'ZzzNum', 'ZzzU']
      : ['Sr', 'Item Code', 'Item Description', 'Technical Specification', 'Qty', 'Unit'];
    const xs = [30, 55, 115, 300, 465, 505];
    labels.forEach((lbl, idx) => pg.drawText(lbl, { x: xs[idx], y, size: 8, font }));
  };

  let y = 740;
  drawHeader(page, y);
  y -= 16;

  for (let i = 1; i <= itemCount; i++) {
    if (y < 40) {
      page = doc.addPage([595, 842]);
      y = 805;
      drawHeader(page, y);
      y -= 16;
    }
    page.drawText(String(i), { x: 30, y, size: 7.5, font });
    page.drawText(`MAT-${String(i).padStart(4, '0')}`, { x: 55, y, size: 7.5, font });
    page.drawText(`Hex Bolt M12x60 Type-${i}`, { x: 115, y, size: 7.5, font });
    page.drawText('SS304, DIN 933, Full Thread', { x: 300, y, size: 7.5, font });
    page.drawText(String(10 + (i % 50)), { x: 465, y, size: 7.5, font });
    page.drawText('Nos', { x: 505, y, size: 7.5, font });
    y -= 15;
  }

  return Buffer.from(await doc.save());
}

async function createBlankMultiPagePdf(pageCount = 10) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    doc.addPage([595, 842]);
  }
  return Buffer.from(await doc.save());
}

async function createProseMultiPagePdf(pageCount = 6, linesPerPage = 14) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 0; p < pageCount; p++) {
    const page = doc.addPage([595, 842]);
    let y = 800;
    for (let l = 1; l <= linesPerPage; l++) {
      const idx = p * linesPerPage + l;
      page.drawText(`Requirement ${idx}: Please supply ${idx + 5} Nos of Industrial Valve Model V-${idx} with SS316 body`, {
        x: 30,
        y,
        size: 8,
        font,
      });
      y -= 18;
    }
  }
  return Buffer.from(await doc.save());
}

function geminiReply(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] }, finishReason: 'STOP' }],
    }),
  };
}

describe('pdfBatchService unit tests', () => {
  test('toPdfBytes and hasPdfSignature validate Buffer, Uint8Array, base64, and invalid inputs', () => {
    expect(pdfBatchService.toPdfBytes(null)).toBeNull();
    expect(pdfBatchService.toPdfBytes('')).toBeNull();
    expect(pdfBatchService.toPdfBytes('   ')).toBeNull();
    expect(pdfBatchService.toPdfBytes(Buffer.alloc(0))).toBeNull();
    expect(pdfBatchService.toPdfBytes(new Uint8Array(0))).toBeNull();
    expect(pdfBatchService.toPdfBytes(12345)).toBeNull();

    const buf = Buffer.from('%PDF-1.4\nhello', 'latin1');
    const u8 = new Uint8Array(buf);
    expect(pdfBatchService.hasPdfSignature(pdfBatchService.toPdfBytes(buf))).toBe(true);
    expect(pdfBatchService.hasPdfSignature(pdfBatchService.toPdfBytes(u8))).toBe(true);
    expect(pdfBatchService.hasPdfSignature(pdfBatchService.toPdfBytes(buf.toString('base64')))).toBe(true);

    expect(pdfBatchService.hasPdfSignature(null)).toBe(false);
    expect(pdfBatchService.hasPdfSignature(new Uint8Array([1, 2, 3]))).toBe(false);
    expect(pdfBatchService.hasPdfSignature(new Uint8Array(Buffer.from('NOT_A_PDF_HEADER')))).toBe(false);
  });

  test('measureDigitalTextQuality distinguishes clean digital text from empty, sparse, or CID garbage', () => {
    expect(pdfBatchService.measureDigitalTextQuality('', 1).isDigitalText).toBe(false);
    expect(pdfBatchService.measureDigitalTextQuality('   \n\t  ', 1).isDigitalText).toBe(false);

    const clean = 'Request for Quotation: Supply 50 Nos Industrial Ball Valve SS316 ₹ 45,000 सामग्री '.repeat(3);
    const cleanQ = pdfBatchService.measureDigitalTextQuality(clean, 1);
    expect(cleanQ.isDigitalText).toBe(true);
    expect(cleanQ.printableRatio).toBeGreaterThanOrEqual(0.95);

    const garbage = '\uE001\uE002\uFFFD\u0007'.repeat(60);
    const garbageQ = pdfBatchService.measureDigitalTextQuality(garbage, 1);
    expect(garbageQ.isDigitalText).toBe(false);
    expect(garbageQ.printableRatio).toBeLessThan(0.5);

    const sparse = 'Page 1 cover';
    expect(pdfBatchService.measureDigitalTextQuality(sparse, 5).isDigitalText).toBe(false);
    expect(pdfBatchService.measureDigitalTextQuality('x'.repeat(100), 0).isDigitalText).toBe(true);
  });

  test('reconstructPageRows groups runs by Y, joins inline words, handles missing transform/width, and splits columns by dynamic gap & X-anchors', () => {
    expect(pdfBatchService.reconstructPageRows([])).toEqual([]);
    expect(pdfBatchService.reconstructPageRows(null)).toEqual([]);
    expect(pdfBatchService.reconstructPageRows([{ str: 'NoTransform' }, { str: 123 }])).toEqual([['NoTransform']]);

    const items = [
      // Row 1 (y=700): Header
      { str: 'Sr', transform: [8, 0, 0, 8, 30, 700], width: 10 },
      { str: 'Item', transform: [8, 0, 0, 8, 100, 700], width: 18 },
      { str: 'Description', transform: [8, 0, 0, 8, 120, 700], width: 42 }, // gap=2pt -> same cell!
      { str: 'Spec', transform: [8, 0, 0, 8, 250, 700], width: 20 },
      { str: 'Qty', transform: [8, 0, 0, 8, 400, 700], width: 16 },
      // Row 2 (y=685): Normal row
      { str: '1', transform: [8, 0, 0, 8, 30, 685], width: 5 },
      { str: 'Hex Bolt', transform: [8, 0, 0, 8, 100, 685], width: 40 },
      { str: 'SS304', transform: [8, 0, 0, 8, 250, 685], width: 25 },
      { str: '25', transform: [8, 0, 0, 8, 400, 685], width: 10 },
      // Row 3 (y=670): Tight-gap row where description nearly touches Spec column anchor at x=250 (gap=2pt)
      { str: '2', transform: [8, 0, 0, 8, 30, 670], width: 5 },
      { str: 'Very Long Copper Cable 4C x 16 sqmm', transform: [8, 0, 0, 8, 100, 670], width: 148 },
      { str: 'IS 1554', transform: [8, 0, 0, 8, 250, 670], width: 30 },
      { str: '50', transform: [8, 0, 0, 8, 400, 670], width: 10 },
      // Row 4 (y=655): Third row reinforcing column anchors + empty/whitespace ignored + fallback transform
      { str: '   ', transform: [8, 0, 0, 8, 10, 655], width: 4 },
      { str: '3', transform: [8, 0, 0, 8, 30, 655], width: 5 },
      { str: 'Ball', transform: [8, 0, 0, 8, 100, 655], width: 15 },
      { str: 'Valve', transform: [8, 0, 0, 8, 115.5, 655], width: 20 }, // gap=0.5pt -> concatenated tightly
      { str: 'SS316', transform: [8, 0, 0, 8, 250, 655], width: 25 },
      { str: '10', transform: [8, 0, 0, 8, 400, 655], width: 10 },
    ];

    const rows = pdfBatchService.reconstructPageRows(items);
    expect(rows).toEqual([
      ['Sr', 'Item Description', 'Spec', 'Qty'],
      ['1', 'Hex Bolt', 'SS304', '25'],
      ['2', 'Very Long Copper Cable 4C x 16 sqmm', 'IS 1554', '50'],
      ['3', 'BallValve', 'SS316', '10'],
    ]);
  });

  test('extractPdfStructuredContent extracts all columnar rows from a real multi-page PDF and fails open on invalid input', async () => {
    const nonPdf = await pdfBatchService.extractPdfStructuredContent(Buffer.from('plain text'));
    expect(nonPdf.isDigitalText).toBe(false);
    expect(nonPdf.rows).toEqual([]);

    const corrupt = await pdfBatchService.extractPdfStructuredContent(Buffer.from('%PDF-1.4\ncorrupted-garbage-stream'));
    expect(corrupt.isDigitalText).toBe(false);
    expect(corrupt.error).toBeDefined();

    const pdfBuf = await createColumnarPdf(65);
    const extracted = await pdfBatchService.extractPdfStructuredContent(pdfBuf);
    expect(extracted.isDigitalText).toBe(true);
    expect(extracted.pageCount).toBeGreaterThanOrEqual(2);
    expect(extracted.rows.length).toBeGreaterThanOrEqual(67);
    expect(extracted.text).toContain('Hex Bolt M12x60 Type-1');
    expect(extracted.text).toContain('Hex Bolt M12x60 Type-65');

    // Mock unpdfModule with empty page + no destroy function
    const emptyPageRes = await pdfBatchService.extractPdfStructuredContent(pdfBuf, {
      unpdfModule: {
        getDocumentProxy: async () => ({
          numPages: 1,
          getPage: async () => ({ getTextContent: async () => ({ items: [] }) }),
        }),
      },
    });
    expect(emptyPageRes.isDigitalText).toBe(false);
    expect(emptyPageRes.rows).toEqual([]);

    // Mock unpdfModule error + destroy path
    let destroyed = false;
    const mockErr = await pdfBatchService.extractPdfStructuredContent(pdfBuf, {
      unpdfModule: {
        getDocumentProxy: async () => ({
          numPages: 1,
          getPage: async () => {
            throw new Error('page read boom');
          },
          destroy: async () => {
            destroyed = true;
          },
        }),
      },
    });
    expect(mockErr.isDigitalText).toBe(false);
    expect(mockErr.error).toContain('page read boom');
    expect(destroyed).toBe(true);
  });

  test('splitPdfIntoPageBatches skips small PDFs, batches large PDFs, enforces maxBatches cap, and fails open on errors', async () => {
    const nonPdf = await pdfBatchService.splitPdfIntoPageBatches('not-a-pdf');
    expect(nonPdf.isMultiPage).toBe(false);

    const corrupt = await pdfBatchService.splitPdfIntoPageBatches(Buffer.from('%PDF-1.4\nbroken'));
    expect(corrupt.isMultiPage).toBe(false);
    expect(corrupt.error).toBeDefined();

    const smallPdf = await createBlankMultiPagePdf(3);
    const smallSplit = await pdfBatchService.splitPdfIntoPageBatches(smallPdf, { pagesPerBatch: 4 });
    expect(smallSplit.isMultiPage).toBe(false);
    expect(smallSplit.pageCount).toBe(3);

    const tenPagePdf = await createBlankMultiPagePdf(10);
    const split = await pdfBatchService.splitPdfIntoPageBatches(tenPagePdf.toString('base64'), { pagesPerBatch: 4 });
    expect(split.isMultiPage).toBe(true);
    expect(split.pageCount).toBe(10);
    expect(split.batches).toHaveLength(3);
    expect(split.batches.map((b) => [b.startPage, b.endPage, b.totalPages])).toEqual([
      [1, 4, 10],
      [5, 8, 10],
      [9, 10, 10],
    ]);

    // Verify maxBatches cap widens effectivePagesPerBatch
    const capped = await pdfBatchService.splitPdfIntoPageBatches(tenPagePdf, { pagesPerBatch: 2, maxBatches: 2 });
    expect(capped.isMultiPage).toBe(true);
    expect(capped.effectivePagesPerBatch).toBe(5);
    expect(capped.batches).toHaveLength(2);

    // Verify copyPages failure branch fails open cleanly
    const origCreate = PDFDocument.create;
    PDFDocument.create = jest.fn(async () => {
      throw new Error('copy failure');
    });
    try {
      const failCopy = await pdfBatchService.splitPdfIntoPageBatches(tenPagePdf, { pagesPerBatch: 4 });
      expect(failCopy.isMultiPage).toBe(false);
      expect(failCopy.error).toContain('copy failure');
    } finally {
      PDFDocument.create = origCreate;
    }
  });
});

describe('Gemini Service PDF fast-track & multi-page batching integration', () => {
  const originalKey = GEMINI_CONFIG.API_KEY;
  const originalFetch = global.fetch;

  beforeEach(() => {
    GEMINI_CONFIG.API_KEY = 'test-pdf-key';
    gemini.resetActiveModelIndex();
    gemini.resetRoundRobinKeyIndex();
    ingestion.primeTaxonomyIndex(taxonomy);
  });

  afterEach(() => {
    GEMINI_CONFIG.API_KEY = originalKey;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  // Answers like the model: one item for every numbered data row in the batch.
  const echoPdfRows = (opts) => {
    const prompt = JSON.parse(opts.body).contents[0].parts.map((p) => p.text || '').join('\n');
    return geminiReply({
      items: [...prompt.matchAll(/^\d+ \| \S+ \| (Hex Bolt[^|]*?) \|.*?\| (\d+) \| Nos/gm)].map((m) => [m[1], Number(m[2]), 'Nos']),
    });
  };
  const digitalPdf = async (items, options) => ({
    inlineData: (await createColumnarPdf(items, options)).toString('base64'),
    mimeType: 'application/pdf',
    fileName: `RFQ_${items}_items.pdf`,
  });

  test('has Gemini read every row of a long digital PDF table in header-repeating batches', async () => {
    global.fetch = jest.fn(async (url, opts) => echoPdfRows(opts));

    const res = await gemini.extractLineItems(await digitalPdf(65));

    expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
    expect(res.extractionMethod).toBe('gemini_pdf_table_chunked');
    expect(res.lineItems).toHaveLength(65);
    for (const [, opts] of global.fetch.mock.calls) {
      const prompt = JSON.parse(opts.body).contents[0].parts.map((p) => p.text || '').join('\n');
      expect(prompt).toContain('TABLE ROW RULES');
      expect(prompt).toContain('Item Description');
    }
  });

  test('rejects a digital PDF table when a batch of its rows comes back empty', async () => {
    let call = 0;
    global.fetch = jest.fn(async (url, opts) => {
      call += 1;
      return call === 1 ? echoPdfRows(opts) : geminiReply({ items: [] });
    });

    const res = await gemini.extractLineItems(await digitalPdf(65));

    expect(res.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
    expect(res.extractionMethod).toBe('gemini_pdf_table_chunked');
    expect(res.lineItems).toEqual([]);
  });

  test('has Gemini read a table without recognisable headers from the PDF itself', async () => {
    let sentParts = [];
    global.fetch = jest.fn(async (url, opts) => {
      sentParts = JSON.parse(opts.body).contents[0].parts;
      return geminiReply({ items: [['Hex Bolt Type-1', 1, 'Nos']] });
    });

    const res = await gemini.extractLineItems(await digitalPdf(12, { unfamiliarHeaders: true }));

    expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
    expect(res.extractionMethod).toBe('gemini_multimodal');
    expect(sentParts.some((part) => part.inline_data?.mime_type === 'application/pdf')).toBe(true);
    expect(sentParts.some((part) => part.text?.startsWith('TABLE ROW RULES'))).toBe(true);
  });

  test('rejects a scanned PDF outright when one page batch cannot be read', async () => {
    const scannedPdf = await createBlankMultiPagePdf(10);
    global.fetch = jest.fn(async (url, opts) => {
      const prompt = JSON.parse(opts.body).contents[0].parts.map((p) => p.text || '').join('\n');
      return prompt.includes('IS PAGES 5 TO 8 OF')
        ? { ok: false, status: 503, statusText: 'Service Unavailable', text: async () => 'overloaded' }
        : geminiReply({ items: [['Coarse River Sand', 100, 'Cu.M']] });
    });

    const res = await gemini.extractLineItems({
      inlineData: scannedPdf.toString('base64'),
      mimeType: 'application/pdf',
      fileName: 'Scanned_BOQ.pdf',
    });

    expect(res.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
    expect(res.extractionMethod).toBe('gemini_pdf_batched');
    expect(res.lineItems).toEqual([]);
    expect(res.error).toContain('Gemini could not read 1 of 3 parts');
  });

  test('rejects a long prose PDF outright when one text batch cannot be read', async () => {
    const pdfBuf = await createProseMultiPagePdf(6, 15);
    global.fetch = jest.fn(async (url, opts) => {
      const prompt = JSON.parse(opts.body).contents[0].parts.map((p) => p.text || '').join('\n');
      return prompt.includes('[PART 2 OF')
        ? { ok: false, status: 503, statusText: 'Service Unavailable', text: async () => 'overloaded' }
        : geminiReply({ items: [['Industrial Valve', 10, 'Nos']] });
    });

    const res = await gemini.extractLineItems({
      inlineData: pdfBuf.toString('base64'),
      mimeType: 'application/pdf',
      fileName: 'Prose_RFQ.pdf',
    });

    expect(res.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
    expect(res.extractionMethod).toBe('gemini_pdf_text_chunked');
    expect(res.lineItems).toEqual([]);
  });

  test('chunks long non-tabular multi-page digital PDF text via gemini_pdf_text_chunked', async () => {
    const pdfBuf = await createProseMultiPagePdf(6, 15); // 90 lines -> >50 lines -> 2 chunks!
    let callIdx = 0;
    global.fetch = jest.fn(async () => {
      callIdx += 1;
      return geminiReply({
        documentTitle: callIdx === 1 ? 'Valve Spares Prose RFQ' : null,
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Hoses, Valves & Fittings',
        items: [[`Industrial Valve Batch-${callIdx}`, 10 * callIdx, 'Nos', 'SS316']],
      });
    });

    const res = await gemini.extractLineItems({
      inlineData: pdfBuf.toString('base64'),
      mimeType: 'application/pdf',
      fileName: 'Prose_RFQ.pdf',
    });

    expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
    expect(res.extractionMethod).toBe('gemini_pdf_text_chunked');
    expect(res.lineItems.length).toBeGreaterThanOrEqual(2);
    expect(res.documentTitle).toBe('Valve Spares Prose RFQ');
  });

  test('splits scanned/image-only multi-page PDF into 4-page batches, handles 503 failover & empty cover page, and returns NO_ITEMS_FOUND when all batches empty', async () => {
    const scannedPdf = await createBlankMultiPagePdf(10); // 10 pages, 0 embedded text -> 3 batches (1-4, 5-8, 9-10)
    let firstCall = true;
    const seenPrompts = [];

    global.fetch = jest.fn(async (url, opts) => {
      const body = JSON.parse(opts.body);
      const userPrompt = body.contents[0].parts.map((p) => p.text || '').join('\n');
      seenPrompts.push(userPrompt);

      // Simulate 503 overload on very first call so pool fails over immediately
      if (firstCall) {
        firstCall = false;
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          text: async () => '{"error":{"code":503,"message":"Model overloaded"}}',
        };
      }
      // Batch 1 (pages 1-4): cover metadata + 0 items (valid empty cover batch!)
      if (userPrompt.includes('IS PAGES 1 TO 4 OF')) {
        return geminiReply({
          documentTitle: 'Scanned BOQ Cover',
          deliveryDate: '2026-11-15',
          deliveryLocation: 'Mumbai Yard',
          majorCategory: 'Civil Works',
          minorCategory: 'Cement Bulkers',
          items: [],
        });
      }
      if (userPrompt.includes('IS PAGES 5 TO 8 OF')) {
        return geminiReply({
          items: [
            ['OPC 53 Grade Cement', 500, 'Bags', 'IS 12269'],
            ['TMT Steel Bar 16mm', 20, 'MT', 'Fe550D'],
          ],
        });
      }
      return geminiReply({
        items: [['Coarse River Sand', 100, 'Cu.M', 'Washed']],
      });
    });

    const res = await gemini.extractLineItems({
      inlineData: scannedPdf.toString('base64'),
      mimeType: 'application/pdf',
      fileName: 'Scanned_BOQ_10p.pdf',
    });

    expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
    expect(res.extractionMethod).toBe('gemini_pdf_batched');
    expect(res.documentTitle).toBe('Scanned BOQ Cover');
    expect(res.deliveryDate).toBe('2026-11-15');
    expect(res.lineItems).toHaveLength(3);
    expect(res.lineItems.map((i) => i.itemName)).toEqual([
      'OPC 53 Grade Cement',
      'TMT Steel Bar 16mm',
      'Coarse River Sand',
    ]);
    expect(seenPrompts.some((p) => p.includes('IS PAGES 1 TO 4 OF 10'))).toBe(true);
    expect(seenPrompts.some((p) => p.includes('IS PAGES 5 TO 8 OF 10'))).toBe(true);
    expect(seenPrompts.some((p) => p.includes('IS PAGES 9 TO 10 OF 10'))).toBe(true);

    // When all scanned batches return valid HTTP 200 with items: [] -> NO_ITEMS_FOUND
    global.fetch = jest.fn(async () => geminiReply({ items: [] }));
    const emptyRes = await gemini.extractLineItems({
      inlineData: scannedPdf.toString('base64'),
      mimeType: 'application/pdf',
      fileName: 'Scanned_TermsOnly.pdf',
    });
    expect(emptyRes.status).toBe(gemini.EXTRACTION_STATUS.NO_ITEMS_FOUND);
    expect(emptyRes.extractionMethod).toBe('gemini_pdf_batched');

    // Non-503 error (HTTP 500) on primary model falls back and advances activeModelIndex on success
    gemini.resetActiveModelIndex();
    let fail500Once = true;
    global.fetch = jest.fn(async () => {
      if (fail500Once) {
        fail500Once = false;
        return {
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          text: async () => '{"error":{"message":"transient upstream 500"}}',
        };
      }
      return geminiReply({ items: [['Flange Gasket', 20, 'Nos', 'PTFE']] });
    });
    const fallback500Res = await gemini.extractLineItems({
      inlineData: scannedPdf.toString('base64'),
      mimeType: 'application/pdf',
      fileName: 'Scanned_Fallback500.pdf',
    });
    expect(fallback500Res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
    expect(fallback500Res.lineItems.length).toBeGreaterThanOrEqual(3);

    // Exhausted budget in batch pool breaks cleanly without hanging
    const origBudget = GEMINI_CONFIG.EXTRACTION_BUDGET_MS;
    const origMinAttempt = GEMINI_CONFIG.MIN_ATTEMPT_MS;
    GEMINI_CONFIG.EXTRACTION_BUDGET_MS = 1;
    GEMINI_CONFIG.MIN_ATTEMPT_MS = 5000;
    try {
      global.fetch = jest.fn(async () => geminiReply({ items: [] }));
      const expiredRes = await gemini.extractLineItems({
        inlineData: scannedPdf.toString('base64'),
        mimeType: 'application/pdf',
        fileName: 'Scanned_ExpiredBudget.pdf',
      });
      expect(expiredRes.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
    } finally {
      GEMINI_CONFIG.EXTRACTION_BUDGET_MS = origBudget;
      GEMINI_CONFIG.MIN_ATTEMPT_MS = origMinAttempt;
    }
  });

  test('mergeBatchMetadata prefers earliest non-empty batch values and splitTextIntoChunks enforces line-count cap', () => {
    expect(gemini.mergeBatchMetadata()).toEqual({});
    const merged = gemini.mergeBatchMetadata([
      null,
      { parsed: null },
      { parsed: { documentTitle: '', deliveryDate: '2026-12-01', majorCategory: 'Civil Works' } },
      { parsed: { documentTitle: 'Later Title', deliveryDate: '2027-01-01', estimatedBudget: 120000 } },
    ]);
    expect(merged).toEqual({
      documentTitle: 'Later Title',
      deliveryDate: '2026-12-01',
      majorCategory: 'Civil Works',
      estimatedBudget: 120000,
    });

    const lines120 = Array.from({ length: 120 }, (_, i) => `Item ${i + 1}: 5 Nos`).join('\n');
    const chunks = gemini.splitTextIntoChunks(lines120, 50000, 50);
    expect(chunks).toHaveLength(3);
    expect(chunks[0].split('\n')).toHaveLength(50);
    expect(chunks[1].split('\n')).toHaveLength(50);
    expect(chunks[2].split('\n')).toHaveLength(20);
  });

  test('ragged wrapped digital PDF uses multimodal PDF extraction', async () => {
    const pdfBuf = await createColumnarPdf(4, { unfamiliarHeaders: true });
    jest.spyOn(pdfBatchService, 'extractPdfStructuredContent').mockResolvedValueOnce({
      isDigitalText: true,
      pageCount: 1,
      text: 'CISCO UC PHONE 6901 | 20 | Units | IT | Hardware',
      rows: [
        ['#', 'Item Description', 'Specification', 'Qty', 'UOM', 'Division', 'Category'],
        ['1', 'CISCO UC PHONE 6901', 'Enterprise IP desk phone', '20', 'Units', 'IT', 'Hardware'],
        ['handset (IT Hardware)'],
        ['2', 'LENOVO THINKPAD', 'Intel Core i5', '15', 'Units', 'IT', 'Laptop'],
        ['12 G', '14-inch FHD laptop'],
        ['3', 'PANEL FC TAKE UP', 'Electrical control', '4', 'Units', 'Engineering Spares', 'Panels'],
        ['Page 1'],
      ],
    });
    global.fetch = jest.fn(async () =>
      geminiReply({
        documentTitle: 'RFQ-TEST-04',
        lineItems: [
          { itemName: 'CISCO UC PHONE 6901', technicalSpecs: 'Enterprise IP desk phone, handset (IT Hardware)', quantity: 20, unit: 'Units', majorCategory: 'IT', minorCategory: 'Hardware' },
          { itemName: 'LENOVO THINKPAD 12 G', technicalSpecs: 'Intel Core i5, 14-inch FHD laptop', quantity: 15, unit: 'Units', majorCategory: 'IT', minorCategory: 'Laptop' },
        ],
      })
    );
    const res = await gemini.extractLineItems({
      inlineData: pdfBuf.toString('base64'),
      mimeType: 'application/pdf',
      fileName: 'RFQ-TEST-04.pdf',
    });
    expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
    expect(res.extractionMethod).toBe('gemini_multimodal');
    expect(res.lineItems).toHaveLength(2);
    expect(res.lineItems[0].unit).toBe('Units');
  });
});
