const {
  DOC_AUTHORITY,
  EXTRACTION_STATUS,
  classifyDocumentAuthority,
  validateUploadFile,
  sniffImageMimeType,
  sanitizePromptFilename,
  MAX_INLINE_IMAGE_OCR_BYTES,
  INVALID_IMAGE_MESSAGE,
  IMAGE_TOO_LARGE_MESSAGE,
  parseDocument,
  parsePdfDocument,
  parsePlainTextDocument,
  parseCsvDocument,
  registerDocumentParser,
  parseMultipartBuffer,
  countReadableChars,
} = require('../src/services/documentParserRegistry');

describe('documentParserRegistry', () => {
  test('classifies document authority across all 3 tiers and supports override', () => {
    expect(classifyDocumentAuthority('GST_Registration_Cert.pdf', '')).toBe(DOC_AUTHORITY.OFFICIAL_CERT_OR_GOV);
    expect(classifyDocumentAuthority('Signed_Anti_Bribery_Policy.pdf', '')).toBe(DOC_AUTHORITY.SIGNED_POLICY_OR_CONTRACT);
    expect(classifyDocumentAuthority('company_brochure.pdf', 'We are a leading manufacturer')).toBe(DOC_AUTHORITY.SELF_DECLARED_PROFILE);
    expect(classifyDocumentAuthority('brochure.pdf', '', DOC_AUTHORITY.OFFICIAL_CERT_OR_GOV)).toBe(DOC_AUTHORITY.OFFICIAL_CERT_OR_GOV);
  });

  test('validates file extensions, MIME types, and max size using repo constants', () => {
    expect(validateUploadFile({ filename: 'iso.pdf', mimeType: 'application/pdf', sizeBytes: 1024 }).valid).toBe(true);
    expect(validateUploadFile({ filename: 'notes.txt', mimeType: 'text/plain', sizeBytes: 100 }).valid).toBe(true);
    expect(validateUploadFile({ filename: 'malware.exe', mimeType: 'application/x-msdownload', sizeBytes: 100 }).valid).toBe(false);
    expect(validateUploadFile({ filename: 'huge.pdf', mimeType: 'application/pdf', sizeBytes: 50 * 1024 * 1024 }).valid).toBe(false);
  });

  test('parses PDF with 1-indexed pages and routes low-text pages to OCR or OCR_REQUIRED', async () => {
    const buffer = Buffer.from('%PDF-1.4 mock');
    const chunks = await parsePdfDocument({
      documentId: 'doc_pdf',
      filename: 'dossier.pdf',
      mimeType: 'application/pdf',
      buffer,
      pdfExtractor: async () => [
        'This is page one with plenty of readable digital text describing ISO 9001:2015 certification and GSTIN details.',
        'Scan', // < 50 readable chars
      ],
      ocrRunner: async ({ pageNumber }) => (pageNumber === 2 ? 'OCR extracted text from scanned page 2.' : null),
    });

    expect(chunks).toHaveLength(2);
    expect(chunks[0].unit_ref).toBe('1');
    expect(chunks[0].extraction_status).toBe(EXTRACTION_STATUS.OK);
    expect(chunks[0].ocr_used).toBe(false);

    expect(chunks[1].unit_ref).toBe('2');
    expect(chunks[1].extraction_status).toBe(EXTRACTION_STATUS.OCR_USED);
    expect(chunks[1].ocr_used).toBe(true);
    expect(chunks[1].text).toContain('OCR extracted text');

    const noOcrChunks = await parsePdfDocument({
      documentId: 'doc_pdf_2',
      filename: 'scanned.pdf',
      mimeType: 'application/pdf',
      buffer,
      pdfExtractor: async () => [''],
      ocrRunner: async () => null,
    });
    expect(noOcrChunks[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
    expect(noOcrChunks[0].ocr_used).toBe(false);
  });

  test('parses TXT and CSV documents and returns typed stubs for binary formats', async () => {
    const txt = parsePlainTextDocument({
      documentId: 'd1',
      filename: 'terms.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Payment Terms\nNet 60 days.'),
    });
    expect(txt[0].extraction_status).toBe(EXTRACTION_STATUS.OK);
    expect(txt[0].unit_type).toBe('section');

    const csv = parseCsvDocument({
      documentId: 'd2',
      filename: 'metrics.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('metric,value\nOTIF,96%'),
    });
    expect(csv[0].extraction_status).toBe(EXTRACTION_STATUS.OK);
    expect(csv[0].unit_type).toBe('sheet');

    const xlsxStub = await parseDocument({
      document_id: 'd3',
      filename: 'boq.xlsx',
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from('stub'),
    });
    expect(xlsxStub[0].extraction_status).toBe(EXTRACTION_STATUS.STUB_UNIMPLEMENTED);
    expect(xlsxStub[0].unit_type).toBe('sheet');

    const imgNoOcr = await parseDocument(
      {
        document_id: 'd4',
        filename: 'cert.png',
        mime_type: 'image/png',
        buffer: Buffer.from('pngbytes'),
      },
      { ocrRunner: async () => null }
    );
    expect(imgNoOcr[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
  });

  test('supports registering custom parsers and parsing direct pre-extracted text', async () => {
    registerDocumentParser('application/x-custom-eval', async ({ documentId, filename, mimeType }) => [
      {
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: DOC_AUTHORITY.SELF_DECLARED_PROFILE,
        unit_type: 'section',
        unit_ref: '1',
        section_heading: 'Custom',
        text: 'Parsed by custom adapter',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.OK,
      },
    ]);

    const res = await parseDocument({
      document_id: 'd_custom',
      filename: 'sample.custom',
      mime_type: 'application/x-custom-eval',
      buffer: Buffer.from('abc'),
    });
    expect(res[0].text).toBe('Parsed by custom adapter');

    const direct = await parseDocument({
      document_id: 'd_direct',
      filename: 'direct.pdf',
      mime_type: 'application/pdf',
      text: 'Direct pre-parsed text content.',
    });
    expect(direct[0].extraction_status).toBe(EXTRACTION_STATUS.OK);
    expect(countReadableChars('a b c')).toBe(3);
  });

  test('parses RFC 7578 multipart/form-data buffers cleanly', () => {
    const boundary = '----TestBoundary123';
    const raw = Buffer.from(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="vendor_id"',
        '',
        'vendor-42',
        `--${boundary}`,
        'Content-Disposition: form-data; name="files"; filename="terms.txt"',
        'Content-Type: text/plain',
        '',
        'Payment terms: Net 60',
        `--${boundary}--`,
        '',
      ].join('\r\n')
    );

    const parsed = parseMultipartBuffer(raw, `multipart/form-data; boundary=${boundary}`);
    expect(parsed.fields.vendor_id).toBe('vendor-42');
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0].filename).toBe('terms.txt');
    expect(parsed.files[0].buffer.toString('utf8')).toBe('Payment terms: Net 60');

    // Missing boundary returns empty
    expect(parseMultipartBuffer(raw, 'application/json')).toEqual({ fields: {}, files: [] });
  });

  test('covers PDF empty buffer, PDF extractor failure with OCR & fallback, image OCR success, unknown MIME, and invalid parser registration', async () => {
    const emptyPdf = await parsePdfDocument({
      documentId: 'empty_pdf',
      filename: 'empty.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.alloc(0),
    });
    expect(emptyPdf[0].extraction_status).toBe(EXTRACTION_STATUS.EMPTY_FILE);

    const failOcrSuccess = await parsePdfDocument({
      documentId: 'fail_pdf_1',
      filename: 'corrupt.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('not-a-pdf'),
      pdfExtractor: async () => {
        throw new Error('corrupt PDF');
      },
      ocrRunner: async () => 'Recovered via OCR',
    });
    expect(failOcrSuccess[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_USED);

    const failOcrNone = await parsePdfDocument({
      documentId: 'fail_pdf_2',
      filename: 'corrupt2.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('not-a-pdf'),
      pdfExtractor: async () => {
        throw new Error('corrupt PDF');
      },
      ocrRunner: async () => null,
    });
    expect(failOcrNone[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    const imgOcr = await parseDocument(
      { document_id: 'img_ok', filename: 'cert.png', mime_type: 'image/png', buffer: Buffer.from('png') },
      { ocrRunner: async () => 'ISO 9001:2015 Verified' }
    );
    expect(imgOcr[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_USED);

    const unknownMime = await parseDocument({
      document_id: 'unk_1',
      filename: 'file.unknown',
      mime_type: 'application/x-unknown-type',
      buffer: Buffer.from('abc'),
    });
    expect(unknownMime[0].extraction_status).toBe(EXTRACTION_STATUS.STUB_UNIMPLEMENTED);

    expect(() => registerDocumentParser('', null)).toThrow();
    expect(validateUploadFile({ filename: 'noext', mimeType: 'application/x-bad', sizeBytes: 10 }).valid).toBe(false);
    expect(parsePlainTextDocument({ documentId: 'e1', filename: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.from('') })[0].extraction_status).toBe(EXTRACTION_STATUS.EMPTY_FILE);
    expect(parseCsvDocument({ documentId: 'e2', filename: 'empty.csv', mimeType: 'text/csv', buffer: Buffer.from('') })[0].extraction_status).toBe(EXTRACTION_STATUS.EMPTY_FILE);

    // Additional branch coverage: xlsx/docx/eml/msg stubs, readMultipartRequest, and fallback MIME resolution
    for (const [fn, mime] of [
      ['book.xls', 'application/vnd.ms-excel'],
      ['policy.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['policy.doc', 'application/msword'],
      ['mail.eml', 'message/rfc822'],
      ['mail.msg', 'application/vnd.ms-outlook'],
      ['photo.jpg', ''],
      ['photo.webp', 'application/octet-stream'],
    ]) {
      const res = await parseDocument({ document_id: `s_${fn}`, filename: fn, mime_type: mime, buffer: Buffer.from('x') }, { ocrRunner: async () => null });
      expect(res.length).toBeGreaterThan(0);
    }

    const { Readable } = require('stream');
    const boundary = '----StreamB';
    const streamPayload = Buffer.from(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="note"',
        '',
        'one',
        `--${boundary}`,
        'Content-Disposition: form-data; name="note"',
        '',
        'two',
        `--${boundary}--`,
        '',
      ].join('\r\n')
    );
    const { readMultipartRequest } = require('../src/services/documentParserRegistry');
    const bufReq = { headers: { 'content-type': `multipart/form-data; boundary="${boundary}"` }, body: streamPayload };
    expect((await readMultipartRequest(bufReq)).fields.note).toEqual(['one', 'two']);

    const streamReq = Readable.from([streamPayload]);
    streamReq.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
    expect((await readMultipartRequest(streamReq)).fields.note).toEqual(['one', 'two']);

    // defaultOcrRunner via geminiService (not configured, success, empty, error)
    const geminiService = require('../src/services/geminiService');
    const cfgSpy = jest.spyOn(geminiService, 'isConfigured').mockReturnValue(false);
    const pdfNotCfg = await parsePdfDocument({
      documentId: 'def_1',
      filename: 'scan.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => [''],
    });
    expect(pdfNotCfg[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    cfgSpy.mockReturnValue(true);
    const genSpy = jest.spyOn(geminiService, 'generateJson').mockResolvedValueOnce({ data: { text: 'OCR from Gemini' } });
    const pdfOcrOk = await parsePdfDocument({
      documentId: 'def_2',
      filename: 'scan2.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => [''],
    });
    expect(pdfOcrOk[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_USED);

    genSpy.mockRejectedValueOnce(new Error('Gemini down'));
    const pdfOcrErr = await parsePdfDocument({
      documentId: 'def_3',
      filename: 'scan3.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => [''],
    });
    expect(pdfOcrErr[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    cfgSpy.mockRestore();
    genSpy.mockRestore();

    // Long heading truncation & base64 data URI / Uint8Array buffer handling
    const longTxt = parsePlainTextDocument({
      documentId: 'long_1',
      filename: 'long.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('A'.repeat(160)),
    });
    expect(longTxt[0].section_heading.length).toBeLessThanOrEqual(120);

    const b64Doc = await parseDocument({
      document_id: 'b64_1',
      filename: 'note.txt',
      mime_type: 'text/plain',
      content: `data:text/plain;base64,${Buffer.from('Hello base64').toString('base64')}`,
    });
    expect(b64Doc[0].text).toBe('Hello base64');

    const u8Doc = await parseDocument({
      document_id: 'u8_1',
      filename: 'note2.txt',
      mime_type: 'text/plain',
      buffer: new Uint8Array(Buffer.from('Hello uint8')),
    });
    expect(u8Doc[0].text).toBe('Hello uint8');

    // Empty/null/non-buffer inputs, normalizeChunk defaults, and oversized file/request
    const emptyTextRes = await parseDocument({ document_id: 'e_t', filename: 'f.txt', mime_type: 'text/plain', content: '   ' });
    expect(emptyTextRes[0].extraction_status).toBe(EXTRACTION_STATUS.EMPTY_FILE);
    const numBufRes = await parseDocument({ document_id: 'n_b', filename: 'f.txt', mime_type: 'text/plain', buffer: 12345 });
    expect(numBufRes[0].extraction_status).toBe(EXTRACTION_STATUS.EMPTY_FILE);
    const emptyChunk = await parseDocument({});
    expect(emptyChunk[0].filename).toBe('document');
    expect(validateUploadFile({ filename: 'f.pdf', mimeType: 'application/octet-stream', sizeBytes: 10 }).mimeType).toBe('application/pdf');
    expect(validateUploadFile({ filename: 'f.unknownext', mimeType: '', sizeBytes: 10 }).valid).toBe(false);
    const { normalizeChunk, resolveMimeType } = require('../src/services/documentParserRegistry');
    expect(normalizeChunk({}).inferred_doc_authority).toBe(DOC_AUTHORITY.SELF_DECLARED_PROFILE);
    expect(resolveMimeType('', '')).toBe('application/octet-stream');

    // Default extractHeading empty fallback & readMultipartRequest 413 guard
    const emptyHeading = parsePlainTextDocument({ documentId: 'eh', filename: 'eh.txt', mimeType: 'text/plain', buffer: Buffer.from('\n  \n') });
    expect(emptyHeading[0].section_heading).toBe('eh.txt');
    const tinyOverLimit = Readable.from([Buffer.from('1234567890')]);
    tinyOverLimit.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
    await expect(readMultipartRequest(tinyOverLimit, 5)).rejects.toMatchObject({ statusCode: 413 });

    // Hit remaining branches: empty filename/text, defaultOcrRunner returning non-string/empty, PDF extractor returning string, parseMultipart with CRLF edge & no filename
    expect(classifyDocumentAuthority('', '')).toBe(DOC_AUTHORITY.SELF_DECLARED_PROFILE);
    expect(validateUploadFile({ filename: 'f.pdf', mimeType: 'application/pdf' }).valid).toBe(true);
    expect(validateUploadFile({ filename: 'f.exe', mimeType: '' }).valid).toBe(false);

    const cfgSpy2 = jest.spyOn(geminiService, 'isConfigured').mockReturnValue(true);
    const genSpy2 = jest.spyOn(geminiService, 'generateJson').mockResolvedValue({ data: { text: '   ' } });
    const emptyOcr = await parsePdfDocument({
      documentId: 'def_empty',
      filename: 'scan.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => [''],
    });
    expect(emptyOcr[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
    cfgSpy2.mockRestore();
    genSpy2.mockRestore();

    // PDF extractor returning empty array + page with null text + no ocrRunner
    const emptyArrPdf = await parsePdfDocument({
      documentId: 'ea_1',
      filename: 'ea.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => [],
      ocrRunner: null,
    });
    expect(emptyArrPdf[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // PDF extractor throwing with ocrRunner: null
    const throwNullOcr = await parsePdfDocument({
      documentId: 'tn_1',
      filename: 'tn.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => { throw new Error('boom'); },
      ocrRunner: null,
    });
    expect(throwNullOcr[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // PDF parse with valid text and default authority
    const okPdf = await parsePdfDocument({
      documentId: 'ok_1',
      filename: 'ok.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => ['This is a clean digital PDF page with more than fifty readable characters describing payment terms Net 60 days.'],
    });
    expect(okPdf[0].extraction_status).toBe(EXTRACTION_STATUS.OK);

    // Multipart buffer with malformed part (no header end) & file without Content-Type & empty trailing
    const weirdMp = Buffer.from(
      `--${boundary}\r\nNoHeaderEndHere\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.txt"\r\n\r\nhello\r\n--${boundary}--\r\n`
    );
    const parsedWeird = parseMultipartBuffer(weirdMp, `multipart/form-data; boundary=${boundary}`);
    expect(parsedWeird.files).toHaveLength(1);
    expect(parsedWeird.files[0].mimeType).toBe('text/plain');

    // readMultipartRequest with string chunk in stream
    const strStream = Readable.from([
      `--${boundary}\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n--${boundary}--\r\n`,
    ]);
    strStream.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
    expect((await readMultipartRequest(strStream)).fields.k).toBe('v');

    // Direct text with fileName alias & documentId alias & no text
    const aliasDoc = await parseDocument({ id: 'alias_1', fileName: 'sub/dir/doc.txt', mimeType: 'text/plain', text: 'Pre-parsed line' });
    expect(aliasDoc[0].filename).toBe('doc.txt');
    expect(aliasDoc[0].document_id).toBe('alias_1');

    // Image stub with empty ocr result & undefined ocrRunner fallback
    const emptyImg = await parseDocument({ document_id: 'im_e', filename: 'p.jpeg', mime_type: 'image/jpeg', buffer: Buffer.alloc(0) }, { ocrRunner: null });
    expect(emptyImg[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // Final branch push: default params on classifyDocumentAuthority/normalizeChunk/parsePdfDocument, non-array pdfExtractor return, multipart no-name/no-boundary
    expect(classifyDocumentAuthority()).toBe(DOC_AUTHORITY.SELF_DECLARED_PROFILE);
    expect(normalizeChunk({ text: '' }).section_heading).toBe('General');
    expect(resolveMimeType('text/plain; charset=utf-8', 'a.txt')).toBe('text/plain');
    expect(validateUploadFile({ filename: '', mimeType: 'application/pdf', sizeBytes: 10 }).valid).toBe(true);
    const nonArrPdf = await parsePdfDocument({
      documentId: 'na_1',
      filename: 'na.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
      pdfExtractor: async () => 'Single string page with more than fifty readable characters describing payment terms and ISO 9001.',
    });
    expect(nonArrPdf[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
    const noNameMp = parseMultipartBuffer(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; foo="bar"\r\n\r\nval\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename=""\r\n\r\nval\r\n--${boundary}--\r\n`),
      `multipart/form-data; boundary=${boundary}`
    );
    expect(noNameMp.files).toHaveLength(0);
    expect(Object.keys(noNameMp.fields)).toEqual(['files']);
    expect(await readMultipartRequest({ body: Buffer.from('x') })).toEqual({ fields: {}, files: [] });
  });

  test('rejects fake PDF missing %PDF- header and marks page 3+ of scanned PDF when OCR cap is reached', async () => {
    const fakePdf = await parsePdfDocument({
      documentId: 'fake_1',
      filename: 'renamed.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('<html><body>not a pdf</body></html>'),
    });
    expect(fakePdf[0].extraction_status).toBe(EXTRACTION_STATUS.INVALID_PDF);
    expect(fakePdf[0].section_heading).toContain('Invalid PDF Header');

    const threePageScanned = await parsePdfDocument({
      documentId: 'scan3',
      filename: 'scanned3.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 stub'),
      pdfExtractor: async () => ['p1', 'p2', 'p3'],
      ocrRunner: async () => null,
    });
    expect(threePageScanned).toHaveLength(3);
    expect(threePageScanned[2].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
    expect(threePageScanned[2].section_heading).toContain('OCR Page Limit Reached');
  });

  test('handles readMultipartRequest 413 on Buffer body and isolates throwing custom parser as PARSE_ERROR', async () => {
    const { readMultipartRequest } = require('../src/services/documentParserRegistry');
    await expect(
      readMultipartRequest({ headers: { 'content-type': 'multipart/form-data; boundary=x' }, body: Buffer.alloc(100) }, 50)
    ).rejects.toMatchObject({ statusCode: 413 });

    registerDocumentParser('application/x-boom-test', async () => {
      throw new Error('custom parser exploded');
    });
    const isolated = await parseDocument({
      document_id: 'boom_1',
      filename: 'boom.xboom',
      mime_type: 'application/x-boom-test',
      buffer: Buffer.from('abc'),
    });
    expect(isolated[0].extraction_status).toBe(EXTRACTION_STATUS.PARSE_ERROR);
    expect(isolated[0].section_heading).toContain('Parse Error');

    // OCR runner throwing on low-text page logs warning & marks OCR_REQUIRED
    const ocrThrowRes = await parsePdfDocument({
      documentId: 'ocr_throw_1',
      filename: 'scan_throw.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 stub'),
      pdfExtractor: async () => ['tiny'],
      ocrRunner: async () => {
        throw new Error('OCR boom');
      },
    });
    expect(ocrThrowRes[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // Real unpdf path with corrupt %PDF- header falls back to OCR_REQUIRED
    const realFail = await parsePdfDocument({
      documentId: 'real_corrupt_1',
      filename: 'real_corrupt.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 not-valid-xref'),
      ocrRunner: async () => null,
    });
    expect(realFail[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // withTimeout timer firing cleanly falls back to OCR_REQUIRED without unhandled rejection
    jest.useFakeTimers();
    const timeoutPromise = parsePdfDocument({
      documentId: 'timeout_1',
      filename: 'slow.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 slow'),
      pdfExtractor: () => new Promise(() => {}),
      ocrRunner: async () => null,
    });
    await jest.advanceTimersByTimeAsync(13000);
    const timeoutRes = await timeoutPromise;
    jest.useRealTimers();
    expect(timeoutRes[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
  });

  test('enforces MAX_TEXT_PAGES_PER_DOC (15), MAX_TEXT_DOC_CHARS, and deadlineAt budget for <60s scan', async () => {
    const { MAX_TEXT_PAGES_PER_DOC, MAX_TEXT_DOC_CHARS, SCAN_LIMIT_MESSAGE } = require('../src/services/documentParserRegistry');

    // 1. >15-page text PDF stops at 15 pages and emits truncation note
    const twentyPages = Array.from({ length: 20 }, (_, i) => `Page ${i + 1}: Veera Solutions Pvt LTD offers comprehensive warranty and Net 60 payment terms across enterprise orders.`);
    const cappedChunks = await parsePdfDocument({
      documentId: 'pdf_20p',
      filename: 'long_dossier.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 20pages'),
      pdfExtractor: async () => twentyPages,
      ocrRunner: async () => null,
      deadlineAt: Date.now() + 50000,
    });
    expect(cappedChunks).toHaveLength(MAX_TEXT_PAGES_PER_DOC);
    expect(cappedChunks[0].truncated).toBe(true);
    expect(cappedChunks[0].pages_scanned).toBe(MAX_TEXT_PAGES_PER_DOC);
    expect(cappedChunks[0].total_pages).toBe(20);
    expect(cappedChunks[0].truncation_reason).toContain(`Scanned first ${MAX_TEXT_PAGES_PER_DOC} of 20 pages within the 60s limit`);

    // 2. Small 1–5 page text PDF finishes cleanly with no truncation
    const smallPages = Array.from({ length: 3 }, (_, i) => `Page ${i + 1}: Veera Solutions Pvt LTD ISO 9001:2015 certified supplier with Net 60 payment terms.`);
    const smallChunks = await parsePdfDocument({
      documentId: 'pdf_3p',
      filename: 'small_dossier.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 3pages'),
      pdfExtractor: async () => smallPages,
      ocrRunner: async () => null,
      deadlineAt: Date.now() + 50000,
    });
    expect(smallChunks).toHaveLength(3);
    expect(smallChunks[0].truncated).toBeUndefined();
    expect(smallChunks[0].pages_scanned).toBe(3);
    expect(smallChunks[0].total_pages).toBe(3);

    // 3. Expired deadlineAt immediately returns PARSE_ERROR with 60s limit message
    const expiredChunks = await parsePdfDocument({
      documentId: 'pdf_expired',
      filename: 'late.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 late'),
      pdfExtractor: async () => smallPages,
      ocrRunner: async () => null,
      deadlineAt: Date.now() - 10,
    });
    expect(expiredChunks[0].extraction_status).toBe(EXTRACTION_STATUS.PARSE_ERROR);
    expect(expiredChunks[0].truncated).toBe(true);
    expect(expiredChunks[0].pages_scanned).toBe(0);
    expect(expiredChunks[0].truncation_reason).toBe(SCAN_LIMIT_MESSAGE);

    // 4. Slow extractor hitting a short deadlineAt stops cleanly without OCR retry
    const hitBudgetChunks = await parsePdfDocument({
      documentId: 'pdf_budget_timeout',
      filename: 'slow_budget.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 slow'),
      pdfExtractor: () => new Promise(() => {}),
      ocrRunner: () => new Promise(() => {}),
      deadlineAt: Date.now() + 20,
    });
    expect(hitBudgetChunks[0].extraction_status).toBe(EXTRACTION_STATUS.PARSE_ERROR);
    expect(hitBudgetChunks[0].truncation_reason).toBe(SCAN_LIMIT_MESSAGE);

    // 5. Large TXT and CSV documents are capped to MAX_TEXT_DOC_CHARS
    const hugeTxt = parsePlainTextDocument({
      documentId: 'huge_txt',
      filename: 'huge.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('X'.repeat(MAX_TEXT_DOC_CHARS + 500)),
    });
    expect(hugeTxt[0].text.length).toBeLessThanOrEqual(MAX_TEXT_DOC_CHARS);
    expect(hugeTxt[0].truncated).toBe(true);
    expect(hugeTxt[0].truncation_reason).toContain('within the 60s limit');

    const hugeCsv = parseCsvDocument({
      documentId: 'huge_csv',
      filename: 'huge.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('a,b\n' + '1,2\n'.repeat(Math.ceil(MAX_TEXT_DOC_CHARS / 3))),
    });
    expect(hugeCsv[0].text.length).toBeLessThanOrEqual(MAX_TEXT_DOC_CHARS);
    expect(hugeCsv[0].truncated).toBe(true);

    // 6. Pre-parsed text exceeding cap also truncates cleanly
    const hugeDirect = await parseDocument({
      document_id: 'huge_direct',
      filename: 'huge.eml',
      mime_type: 'message/rfc822',
      text: 'Y'.repeat(MAX_TEXT_DOC_CHARS + 200),
    });
    expect(hugeDirect[0].text.length).toBeLessThanOrEqual(MAX_TEXT_DOC_CHARS);
    expect(hugeDirect[0].truncated).toBe(true);

    // 7. Route CSV through parseDocument registry wrapper (covers PARSER_REGISTRY text/csv arrow)
    const csvViaRegistry = await parseDocument({
      document_id: 'csv_reg',
      filename: 'metrics.csv',
      mime_type: 'text/csv',
      buffer: Buffer.from('metric,value\nOTIF,98%'),
    });
    expect(csvViaRegistry[0].unit_type).toBe('sheet');
    expect(csvViaRegistry[0].extraction_status).toBe(EXTRACTION_STATUS.OK);

    // 8. Real valid PDF parsed through unpdf getPage() loop + pdf-lib multi-page & truncation coverage
    const { PDFDocument } = require('pdf-lib');
    const smallPdfDoc = await PDFDocument.create();
    const p1 = smallPdfDoc.addPage([400, 200]);
    p1.drawText('Veera Solutions Pvt LTD extends Net 60 days payment terms with full DDP freight inclusivity and ISO 9001:2015 certification.', { x: 10, y: 100, size: 10 });
    const smallPdfBytes = Buffer.from(await smallPdfDoc.save());
    const realSmall = await parsePdfDocument({
      documentId: 'real_small_pdf',
      filename: 'real_small.pdf',
      mimeType: 'application/pdf',
      buffer: smallPdfBytes,
      ocrRunner: async () => null,
      deadlineAt: Date.now() + 50000,
    });
    expect(realSmall).toHaveLength(1);
    expect(realSmall[0].pages_scanned).toBe(1);
    expect(realSmall[0].total_pages).toBe(1);
    expect(realSmall[0].truncated).toBeUndefined();

    const longPdfDoc = await PDFDocument.create();
    for (let i = 0; i < 16; i += 1) {
      const pg = longPdfDoc.addPage([400, 200]);
      pg.drawText(`Page ${i + 1}: Veera Solutions Pvt LTD certified enterprise supplier policy document text content for testing.`, { x: 10, y: 100, size: 10 });
    }
    const longPdfBytes = Buffer.from(await longPdfDoc.save());
    const realLong = await parsePdfDocument({
      documentId: 'real_long_pdf',
      filename: 'real_long.pdf',
      mimeType: 'application/pdf',
      buffer: longPdfBytes,
      ocrRunner: async () => null,
      deadlineAt: Date.now() + 50000,
    });
    expect(realLong).toHaveLength(MAX_TEXT_PAGES_PER_DOC);
    expect(realLong[0].truncated).toBe(true);
    expect(realLong[0].total_pages).toBe(16);
    expect(realLong[0].truncation_reason).toContain(`Scanned first ${MAX_TEXT_PAGES_PER_DOC} of 16 pages within the 60s limit`);

    // 9 & 10. Direct unpdfModule injection: covers extractText fallback (array >15, string, empty, non-truncated) and mid-loop deadline break deterministically in both local and CI runs
    const baseNow = 10000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseNow);
    let pageCalls = 0;

    const fallbackMockUnpdf = {
      getDocumentProxy: async () => ({ numPages: 0 }),
      extractText: async () => ({
        text: Array.from({ length: 17 }, (_, i) => `Fallback page ${i + 1} with sufficient readable text content for parser verification.`),
      }),
    };
    const fallbackSliced = await parsePdfDocument({
      documentId: 'mock_unpdf_fallback',
      filename: 'fallback.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      unpdfModule: fallbackMockUnpdf,
      ocrRunner: async () => null,
      deadlineAt: baseNow + 50000,
    });
    expect(fallbackSliced).toHaveLength(MAX_TEXT_PAGES_PER_DOC);
    expect(fallbackSliced[0].truncated).toBe(true);

    const fallbackStr = await parsePdfDocument({
      documentId: 'mock_unpdf_str',
      filename: 'fallback_str.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      unpdfModule: {
        getDocumentProxy: async () => ({ numPages: 0 }),
        extractText: async () => ({ text: 'Single string page with more than fifty readable characters describing payment terms and ISO 9001.' }),
      },
      ocrRunner: async () => null,
      deadlineAt: baseNow + 50000,
    });
    expect(fallbackStr).toHaveLength(1);
    expect(fallbackStr[0].truncated).toBeUndefined();

    const fallbackEmpty = await parsePdfDocument({
      documentId: 'mock_unpdf_empty',
      filename: 'fallback_empty.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      unpdfModule: {
        getDocumentProxy: async () => ({ numPages: 0 }),
        extractText: async () => ({ text: [] }),
      },
      ocrRunner: async () => null,
      deadlineAt: baseNow + 50000,
    });
    expect(fallbackEmpty[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    const noItemsMockUnpdf = {
      getDocumentProxy: async () => ({
        numPages: 1,
        getPage: async () => ({
          getTextContent: async () => ({ items: null }),
        }),
      }),
    };
    const noItemsChunks = await parsePdfDocument({
      documentId: 'mock_unpdf_noitems',
      filename: 'noitems.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      unpdfModule: noItemsMockUnpdf,
      ocrRunner: async () => null,
      deadlineAt: baseNow + 50000,
    });
    expect(noItemsChunks[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    const breakMockUnpdf = {
      getDocumentProxy: async () => ({
        numPages: 3,
        getPage: async (p) => {
          pageCalls += 1;
          if (p === 1) nowSpy.mockReturnValue(baseNow + 60000);
          return {
            getTextContent: async () => ({
              items: [{ str: 'Veera Solutions Pvt LTD Net 60 payment terms policy text line item.' }, { bad: true }],
            }),
          };
        },
      }),
    };
    const breakChunks = await parsePdfDocument({
      documentId: 'mock_unpdf_break',
      filename: 'break.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      unpdfModule: breakMockUnpdf,
      ocrRunner: async () => null,
      deadlineAt: baseNow + 50000,
    });
    nowSpy.mockRestore();
    expect(pageCalls).toBe(1);
    expect(breakChunks).toHaveLength(1);
    expect(breakChunks[0].truncated).toBe(true);
    expect(breakChunks[0].pages_scanned).toBe(1);
    expect(breakChunks[0].total_pages).toBe(3);

    // 10b. Low-text page OCR hitting budget limit inside the page loop (lines 511 & 522)
    const nowSpyLoop = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const loopBudgetRes = await parsePdfDocument({
      documentId: 'loop_budget_zero',
      filename: 'loop_zero.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      pdfExtractor: async () => {
        nowSpyLoop.mockReturnValue(9000);
        return ['short'];
      },
      ocrRunner: async () => 'should not run',
      deadlineAt: 5000,
    });
    nowSpyLoop.mockRestore();
    expect(loopBudgetRes[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
    expect(loopBudgetRes[0].truncated).toBe(true);
    expect(loopBudgetRes[0].truncation_reason).toBe(SCAN_LIMIT_MESSAGE);

    // 10c. Additional branch coverage: getRemainingBudgetMs default, normalizeChunk empty heading,
    // null buffers on TXT/CSV, trailing-slash filenames, 3-value multipart field, missing Content-Disposition,
    // truncated multipart buffer, and custom parser returning chunk without extraction_status
    const { getRemainingBudgetMs, normalizeChunk } = require('../src/services/documentParserRegistry');
    expect(getRemainingBudgetMs(undefined)).toBeGreaterThan(0);
    expect(normalizeChunk({ section_heading: '' }).section_heading).toBe('General');
    expect(parsePlainTextDocument({ documentId: 'nb1', filename: 'n.txt', mimeType: 'text/plain', buffer: null })[0].extraction_status).toBe(EXTRACTION_STATUS.EMPTY_FILE);
    expect(parseCsvDocument({ documentId: 'nb2', filename: 'n.csv', mimeType: 'text/csv', buffer: null })[0].extraction_status).toBe(EXTRACTION_STATUS.EMPTY_FILE);

    const trailingSlashDoc = await parseDocument({ filename: 'folder/', mime_type: 'text/plain', buffer: Buffer.from('hi') });
    expect(trailingSlashDoc[0].filename).toBe('document');

    registerDocumentParser('application/x-minimal-eval', async () => [{ text: 'minimal' }]);
    const minimalParsed = await parseDocument({ filename: 'm.min', mime_type: 'application/x-minimal-eval', buffer: Buffer.from('x') });
    expect(minimalParsed[0].text).toBe('minimal');

    const b = '----CovB';
    const mpExtra = Buffer.from(
      [
        `--${b}`,
        'Content-Type: text/plain',
        '',
        'no-disp',
        `--${b}`,
        'Content-Disposition: form-data; name="arr"',
        '',
        '1',
        `--${b}`,
        'Content-Disposition: form-data; name="arr"',
        '',
        '2',
        `--${b}`,
        'Content-Disposition: form-data; name="arr"',
        '',
        '3',
        `--${b}`,
        'Content-Disposition: form-data; name="f"; filename="dir/"',
        '',
        'bytes',
        `--${b}--`,
      ].join('\r\n')
    );
    const extraParsed = parseMultipartBuffer(mpExtra, `multipart/form-data; boundary=${b}`);
    expect(extraParsed.fields.arr).toEqual(['1', '2', '3']);
    expect(extraParsed.files[0].filename).toBe('upload');
    const truncatedMp = parseMultipartBuffer(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="x"\r\n\r\npartial`), `multipart/form-data; boundary=${b}`);
    expect(truncatedMp.fields).toEqual({});

    // defaultOcrRunner via parsePdfDocument error path (pageNumber === null) & empty buffer
    const geminiSvc = require('../src/services/geminiService');
    const cSpy = jest.spyOn(geminiSvc, 'isConfigured').mockReturnValue(true);
    const gSpy = jest.spyOn(geminiSvc, 'generateJson').mockResolvedValue({ data: { text: 'Error fallback OCR' } });
    const errOcrDef = await parsePdfDocument({
      documentId: 'def_err_ocr',
      filename: 'err_ocr.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      pdfExtractor: async () => { throw new Error('corrupt'); },
    });
    expect(errOcrDef[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_USED);
    cSpy.mockRestore();
    gSpy.mockRestore();

    // Direct parseDocument passing unpdfModule option
    const viaParseDoc = await parseDocument(
      { filename: 'u.pdf', mime_type: 'application/pdf', buffer: Buffer.from('%PDF-1.4 mock') },
      { unpdfModule: noItemsMockUnpdf, ocrRunner: async () => null }
    );
    expect(viaParseDoc[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // 11. OCR runner rejection inside PDF extraction error catch path (line 420)
    const ocrThrowInCatch = await parsePdfDocument({
      documentId: 'ocr_throw_catch',
      filename: 'ocr_throw.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      pdfExtractor: async () => {
        throw new Error('corrupt stream');
      },
      ocrRunner: async () => {
        throw new Error('ocr failed');
      },
      deadlineAt: Date.now() + 5000,
    });
    expect(ocrThrowInCatch[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // 12. OCR budget exhausted during PDF extraction error path (covers ocrBudgetMs <= 0 branch deterministically)
    const nowSpy2 = jest.spyOn(Date, 'now').mockReturnValue(50000);
    const ocrExhausted = await parsePdfDocument({
      documentId: 'ocr_budget_zero',
      filename: 'ocr_zero.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 mock'),
      pdfExtractor: async () => {
        nowSpy2.mockReturnValue(60000);
        throw new Error('corrupt stream');
      },
      ocrRunner: async () => 'should not run',
      deadlineAt: 55000,
    });
    nowSpy2.mockRestore();
    expect(ocrExhausted[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
    expect(ocrExhausted[0].truncated).toBe(true);
    expect(ocrExhausted[0].truncation_reason).toBe(SCAN_LIMIT_MESSAGE);
  });

  test('image hardening: magic-byte sniffing, image/jpg normalization, INVALID_IMAGE rejection, timeout, size cap, and filename sanitization', async () => {
    const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const validWebp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
    const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const fakePdf = Buffer.from('%PDF-1.4 disguised as jpg');
    const fakeHtml = Buffer.from('<html><script>alert(1)</script></html>');
    const fakeExe = Buffer.from('MZ\x90\x00\x03\x00\x00\x00');

    expect(sniffImageMimeType(validJpeg)).toBe('image/jpeg');
    expect(sniffImageMimeType(validPng)).toBe('image/png');
    expect(sniffImageMimeType(validWebp)).toBe('image/webp');
    expect(sniffImageMimeType(Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('JUNK')]))).toBeNull();
    expect(sniffImageMimeType(Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x02, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('VP8 ')]))).toBeNull();
    expect(sniffImageMimeType(fakeSvg)).toBeNull();
    expect(sniffImageMimeType(fakePdf)).toBeNull();
    expect(sniffImageMimeType(Buffer.from([0xff, 0xd8]))).toBeNull();

    // Valid JPEG/PNG/WebP pass, including non-standard image/jpg normalized to image/jpeg
    expect(validateUploadFile({ filename: 'iso.JPG', mimeType: 'image/jpg', sizeBytes: validJpeg.length, buffer: validJpeg })).toEqual({
      valid: true,
      error: null,
      mimeType: 'image/jpeg',
    });
    expect(validateUploadFile({ filename: 'gst.png', mimeType: 'image/png', sizeBytes: validPng.length, buffer: validPng }).mimeType).toBe('image/png');
    expect(validateUploadFile({ filename: 'cert.webp', mimeType: 'image/webp', sizeBytes: validWebp.length, buffer: validWebp }).mimeType).toBe('image/webp');

    // Renamed non-images and corrupt headers are rejected as INVALID_IMAGE before R2/OCR
    for (const [name, buf] of [
      ['fake.jpg', fakeSvg],
      ['fake.jpg', fakeHtml],
      ['fake.jpg', fakeExe],
      ['fake.jpg', fakePdf],
      ['corrupt.jpeg', Buffer.from('not-a-jpeg')],
      ['bad_mime.jpg', fakeSvg],
    ]) {
      const check = validateUploadFile({ filename: name, mimeType: 'image/jpeg', sizeBytes: buf.length, buffer: buf });
      expect(check.valid).toBe(false);
      expect(check.code).toBe('INVALID_IMAGE');
      expect(check.error).toBe(INVALID_IMAGE_MESSAGE);
    }

    // image/jpg with invalid bytes is rejected
    expect(validateUploadFile({ filename: 'bad.jpg', mimeType: 'image/jpg', sizeBytes: fakeHtml.length, buffer: fakeHtml }).code).toBe('INVALID_IMAGE');

    // Oversized valid JPEG (> inline OCR cap) returns IMAGE_TOO_LARGE cleanly
    const oversizedJpeg = Buffer.alloc(MAX_INLINE_IMAGE_OCR_BYTES + 64, 0);
    oversizedJpeg[0] = 0xff;
    oversizedJpeg[1] = 0xd8;
    oversizedJpeg[2] = 0xff;
    const tooLargeChunks = await parseDocument({
      document_id: 'img_huge',
      filename: 'huge_scan.jpg',
      mime_type: 'image/jpeg',
      buffer: oversizedJpeg,
    });
    expect(tooLargeChunks[0].extraction_status).toBe(EXTRACTION_STATUS.IMAGE_TOO_LARGE);
    expect(tooLargeChunks[0].truncation_reason).toBe(IMAGE_TOO_LARGE_MESSAGE);

    // Exhausted deadlineAt skips OCR cleanly
    const expiredDeadlineChunks = await parseDocument(
      { document_id: 'img_exp', filename: 'late.jpg', mime_type: 'image/jpeg', buffer: validJpeg },
      { deadlineAt: Date.now() - 1000, ocrRunner: async () => 'should not run' }
    );
    expect(expiredDeadlineChunks[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);
    expect(expiredDeadlineChunks[0].truncated).toBe(true);

    // Stalled image OCR times out cleanly to OCR_REQUIRED
    const stalledChunks = await parseDocument(
      { document_id: 'img_stall', filename: 'slow.jpg', mime_type: 'image/jpeg', buffer: validJpeg },
      {
        deadlineAt: Date.now() + 30,
        ocrRunner: async () => new Promise(() => {}),
      }
    );
    expect(stalledChunks[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_REQUIRED);

    // Filename sanitization strips quotes/newlines/control chars before hitting generateJson
    expect(sanitizePromptFilename('iso"\n`ignore\r\nprev\'.jpg')).toBe('iso ignore prev .jpg');
    const geminiService = require('../src/services/geminiService');
    const cfgSpy = jest.spyOn(geminiService, 'isConfigured').mockReturnValue(true);
    const genSpy = jest.spyOn(geminiService, 'generateJson').mockResolvedValue({ data: { text: 'ISO 9001 Cert' } });
    const sanitizedChunks = await parseDocument(
      { document_id: 'img_fn', filename: 'iso"\nignore.jpg', mime_type: 'image/jpeg', buffer: validJpeg },
      { deadlineAt: Date.now() + 5000 }
    );
    expect(sanitizedChunks[0].extraction_status).toBe(EXTRACTION_STATUS.OCR_USED);
    expect(genSpy).toHaveBeenCalledTimes(1);
    const callArg = genSpy.mock.calls[0][0];
    expect(callArg.prompt).not.toContain('\n');
    expect(callArg.prompt).toContain('do NOT substitute 0/O, 1/I, 5/S, or 8/B');
    expect(callArg.budgetMs).toBeGreaterThan(0);
    expect(callArg.label).not.toContain('\n');
    cfgSpy.mockRestore();
    genSpy.mockRestore();

    // Corrupt image with default (real) ocrRunner returns INVALID_IMAGE
    const corruptDirect = await parseDocument({
      document_id: 'img_corrupt',
      filename: 'corrupt.jpg',
      mime_type: 'image/jpeg',
      buffer: Buffer.from('not-really-a-jpeg'),
    });
    expect(corruptDirect[0].extraction_status).toBe(EXTRACTION_STATUS.INVALID_IMAGE);
  });
});
