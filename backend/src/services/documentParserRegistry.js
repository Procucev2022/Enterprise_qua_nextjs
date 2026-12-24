/**
 * Unified Multi-Format Document Ingestion Adapter & Parser Registry
 *
 * Dispatches uploaded documents by MIME type (with extension fallback) into a
 * normalized chunk shape so new formats (.xlsx, .docx, images, .eml) plug in
 * without touching matching or scoring logic.
 */

const path = require('path');
const crypto = require('crypto');
const {
  ACCOUNT_DOCUMENT_ALLOWED_EXTENSIONS,
  ACCOUNT_DOCUMENT_MAX_BYTES,
  RFQ_ATTACHMENT_CONFIG,
} = require('../config/constants');
const { sanitizeTextForModel } = require('./documentTextSanitizer');
const { logger } = require('./loggerService');

const DOC_AUTHORITY = Object.freeze({
  OFFICIAL_CERT_OR_GOV: 'OFFICIAL_CERT_OR_GOV',
  SIGNED_POLICY_OR_CONTRACT: 'SIGNED_POLICY_OR_CONTRACT',
  SELF_DECLARED_PROFILE: 'SELF_DECLARED_PROFILE',
});

const EXTRACTION_STATUS = Object.freeze({
  OK: 'OK',
  OCR_USED: 'OCR_USED',
  OCR_REQUIRED: 'OCR_REQUIRED',
  EMPTY_FILE: 'EMPTY_FILE',
  INVALID_PDF: 'INVALID_PDF',
  STUB_UNIMPLEMENTED: 'STUB_UNIMPLEMENTED',
  PARSE_ERROR: 'PARSE_ERROR',
});

const MIN_READABLE_CHARS_PER_PAGE = 50;
const MAX_OCR_PAGES_PER_DOC = 2;
const PDF_PARSE_TIMEOUT_MS = 12000;
const MAX_MULTIPART_TOTAL_BYTES = Math.min(ACCOUNT_DOCUMENT_MAX_BYTES * 2, 40 * 1024 * 1024);

function withTimeout(promise, ms, label) {
  let timer = null;
  const safePromise = Promise.resolve(promise);
  safePromise.catch(() => {});
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([safePromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const EXTENSION_TO_MIME = Object.freeze({
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.eml': 'message/rfc822',
  '.msg': 'application/vnd.ms-outlook',
});

function countReadableChars(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

function classifyDocumentAuthority(filename = '', text = '', override = null) {
  if (override && DOC_AUTHORITY[override]) return DOC_AUTHORITY[override];
  const probe = `${String(filename || '')}\n${String(text || '').slice(0, 1500)}`.toLowerCase().replace(/[_-]+/g, ' ');

  if (
    /\b(gst(?:in)?[\s_-]*(?:reg(?:istration)?|cert(?:ificate)?)|form\s*gst|pan\s*card|income\s*tax|certificate\s+of\s+incorporation|iso[\s/-]?(?:9001|14001|45001|27001|17025)|nabl|audited\s+financial|balance\s+sheet|statutory\s+audit|udyam|msme\s+cert|crisil|icra|credit\s+rating\s+(?:letter|report)|tuv|sgs|bureau\s+veritas)\b/i.test(
      probe
    )
  ) {
    return DOC_AUTHORITY.OFFICIAL_CERT_OR_GOV;
  }

  if (
    /\b(signed|executed|agreement|contract|sla\b|service\s+level|anti[\s-]?bribery|ethics\s+policy|code\s+of\s+conduct|nda\b|bcp\b|business\s+continuity\s+plan|rate\s+contract)\b/i.test(
      probe
    )
  ) {
    return DOC_AUTHORITY.SIGNED_POLICY_OR_CONTRACT;
  }

  return DOC_AUTHORITY.SELF_DECLARED_PROFILE;
}

function extractHeading(text, fallback = 'General') {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] || '';
  if (first.length > 0 && first.length <= 120) return first;
  return first ? first.slice(0, 117) + '...' : fallback;
}

function normalizeChunk({
  document_id,
  filename,
  mime_type,
  inferred_doc_authority,
  unit_type = 'page',
  unit_ref = '1',
  section_heading = 'General',
  text = '',
  ocr_used = false,
  extraction_status = EXTRACTION_STATUS.OK,
}) {
  const cleanText = sanitizeTextForModel(text).text;
  return {
    document_id: String(document_id || ''),
    filename: String(filename || 'document'),
    mime_type: String(mime_type || 'application/octet-stream'),
    inferred_doc_authority: DOC_AUTHORITY[inferred_doc_authority] || DOC_AUTHORITY.SELF_DECLARED_PROFILE,
    unit_type,
    unit_ref: String(unit_ref),
    section_heading: String(section_heading || 'General'),
    text: cleanText,
    ocr_used: Boolean(ocr_used),
    extraction_status,
  };
}

function resolveMimeType(mimeType, filename) {
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (cleanMime && cleanMime !== 'application/octet-stream') return cleanMime;
  const ext = path.extname(String(filename || '')).toLowerCase();
  return EXTENSION_TO_MIME[ext] || cleanMime || 'application/octet-stream';
}

function validateUploadFile({ filename, mimeType, sizeBytes }) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const resolvedMime = resolveMimeType(mimeType, filename);

  const allowedExt = new Set([
    ...ACCOUNT_DOCUMENT_ALLOWED_EXTENSIONS.map((e) => e.toLowerCase()),
    '.txt',
    '.csv',
    '.eml',
    '.msg',
    '.webp',
  ]);
  const allowedMimes = new Set([
    ...RFQ_ATTACHMENT_CONFIG.ALLOWED_MIME_TYPES.map((m) => m.toLowerCase()),
  ]);

  if (ext && !allowedExt.has(ext) && !allowedMimes.has(resolvedMime)) {
    return {
      valid: false,
      error: `Unsupported file format "${ext || resolvedMime}". Allowed: ${Array.from(allowedExt).join(', ')}.`,
      mimeType: resolvedMime,
    };
  }
  if (!ext && !allowedMimes.has(resolvedMime)) {
    return {
      valid: false,
      error: `Unsupported MIME type "${resolvedMime}".`,
      mimeType: resolvedMime,
    };
  }
  if (typeof sizeBytes === 'number' && sizeBytes > ACCOUNT_DOCUMENT_MAX_BYTES) {
    const maxMb = Math.round(ACCOUNT_DOCUMENT_MAX_BYTES / (1024 * 1024));
    return {
      valid: false,
      error: `File "${filename}" exceeds the maximum allowed size of ${maxMb} MB.`,
      mimeType: resolvedMime,
    };
  }
  return { valid: true, error: null, mimeType: resolvedMime };
}

function toBuffer(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    const stripped = trimmed.replace(/^data:[^;]+;base64,/, '');
    return Buffer.from(stripped, 'base64');
  }
  return null;
}

async function defaultOcrRunner({ buffer, mimeType, pageNumber, filename }) {
  try {
    const geminiService = require('./geminiService');
    if (typeof geminiService.isConfigured !== 'function' || !geminiService.isConfigured()) {
      return null;
    }
    if (!buffer || buffer.length === 0) return null;
    const result = await geminiService.generateJson({
      prompt: `Transcribe all legible text verbatim from "${filename}"${pageNumber ? ` (page ${pageNumber})` : ''}. Return strictly JSON: {"text": "..."}.`,
      inlineParts: [{ mimeType, data: buffer.toString('base64') }],
      label: `eval_ocr_${filename}`,
      tier: 'fast',
    });
    const text = result?.data?.text;
    return typeof text === 'string' && text.trim().length > 0 ? text.trim() : null;
  } catch (err) {
    logger.warn('OCR runner failed during document ingestion', { filename, pageNumber, error: err?.message }, 'DOC_PARSER');
    return null;
  }
}

async function parsePdfDocument({ documentId, filename, mimeType, buffer, authorityOverride, ocrRunner, pdfExtractor }) {
  if (!buffer || buffer.length === 0) {
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: classifyDocumentAuthority(filename, '', authorityOverride),
        unit_type: 'page',
        unit_ref: '1',
        section_heading: `${filename} (Empty File)`,
        text: '',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.EMPTY_FILE,
      }),
    ];
  }

  // Reject fake/renamed non-PDF files cleanly when using the real extractor
  if (typeof pdfExtractor !== 'function' && buffer.slice(0, 5).toString('latin1') !== '%PDF-') {
    logger.warn('Uploaded .pdf file is missing %PDF- header; marking INVALID_PDF', { filename }, 'DOC_PARSER');
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: classifyDocumentAuthority(filename, '', authorityOverride),
        unit_type: 'page',
        unit_ref: '1',
        section_heading: `${filename} (Invalid PDF Header)`,
        text: '',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.INVALID_PDF,
      }),
    ];
  }

  let pages = null;
  try {
    if (typeof pdfExtractor === 'function') {
      pages = await withTimeout(Promise.resolve(pdfExtractor(buffer)), PDF_PARSE_TIMEOUT_MS, `PDF extraction for ${filename}`);
    } else {
      const extractPromise = (async () => {
        const unpdf = await import('unpdf');
        const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const pdf = await unpdf.getDocumentProxy(uint8);
        const extracted = await unpdf.extractText(pdf, { mergePages: false });
        return Array.isArray(extracted?.text) ? extracted.text : [String(extracted?.text || '')];
      })();
      pages = await withTimeout(extractPromise, PDF_PARSE_TIMEOUT_MS, `PDF extraction for ${filename}`);
    }
  } catch (err) {
    logger.warn('PDF text extraction failed; attempting OCR fallback', { filename, error: err?.message }, 'DOC_PARSER');
    const runner = ocrRunner === undefined ? defaultOcrRunner : ocrRunner;
    const ocrText = typeof runner === 'function' ? await runner({ buffer, mimeType, pageNumber: null, filename }) : null;
    if (ocrText) {
      return [
        normalizeChunk({
          document_id: documentId,
          filename,
          mime_type: mimeType,
          inferred_doc_authority: classifyDocumentAuthority(filename, ocrText, authorityOverride),
          unit_type: 'page',
          unit_ref: '1',
          section_heading: extractHeading(ocrText, filename),
          text: ocrText,
          ocr_used: true,
          extraction_status: EXTRACTION_STATUS.OCR_USED,
        }),
      ];
    }
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: classifyDocumentAuthority(filename, '', authorityOverride),
        unit_type: 'page',
        unit_ref: '1',
        section_heading: filename,
        text: '',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.OCR_REQUIRED,
      }),
    ];
  }

  const pageList = Array.isArray(pages) && pages.length > 0 ? pages : [''];
  const combinedPreview = pageList.slice(0, 2).join('\n');
  const docAuthority = classifyDocumentAuthority(filename, combinedPreview, authorityOverride);
  const runner = ocrRunner === undefined ? defaultOcrRunner : ocrRunner;
  const chunks = [];
  let ocrAttempts = 0;

  for (let i = 0; i < pageList.length; i += 1) {
    const pageNum = i + 1;
    const rawText = String(pageList[i] || '');
    const readableCount = countReadableChars(rawText);

    if (readableCount < MIN_READABLE_CHARS_PER_PAGE) {
      const canRunOcr = typeof runner === 'function' && ocrAttempts < MAX_OCR_PAGES_PER_DOC;
      if (canRunOcr) ocrAttempts += 1;
      const ocrText = canRunOcr
        ? await withTimeout(Promise.resolve(runner({ buffer, mimeType, pageNumber: pageNum, filename })), PDF_PARSE_TIMEOUT_MS, `OCR for ${filename} page ${pageNum}`).catch((err) => {
            logger.warn('OCR attempt failed or timed out for PDF page', { filename, pageNumber: pageNum, error: err?.message }, 'DOC_PARSER');
            return null;
          })
        : null;
      if (ocrText) {
        chunks.push(
          normalizeChunk({
            document_id: documentId,
            filename,
            mime_type: mimeType,
            inferred_doc_authority: docAuthority,
            unit_type: 'page',
            unit_ref: String(pageNum),
            section_heading: extractHeading(ocrText, `Page ${pageNum}`),
            text: ocrText,
            ocr_used: true,
            extraction_status: EXTRACTION_STATUS.OCR_USED,
          })
        );
      } else {
        const hitOcrCap = !canRunOcr && typeof runner === 'function' && ocrAttempts >= MAX_OCR_PAGES_PER_DOC;
        chunks.push(
          normalizeChunk({
            document_id: documentId,
            filename,
            mime_type: mimeType,
            inferred_doc_authority: docAuthority,
            unit_type: 'page',
            unit_ref: String(pageNum),
            section_heading: hitOcrCap
              ? `Page ${pageNum} (OCR Page Limit Reached — Manual Review Required)`
              : `Page ${pageNum} (OCR Required)`,
            text: rawText,
            ocr_used: false,
            extraction_status: EXTRACTION_STATUS.OCR_REQUIRED,
          })
        );
      }
      continue;
    }

    chunks.push(
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: docAuthority,
        unit_type: 'page',
        unit_ref: String(pageNum),
        section_heading: extractHeading(rawText, `Page ${pageNum}`),
        text: rawText,
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.OK,
      })
    );
  }

  return chunks;
}

function parsePlainTextDocument({ documentId, filename, mimeType, buffer, authorityOverride }) {
  const text = buffer ? buffer.toString('utf8') : '';
  const authority = classifyDocumentAuthority(filename, text, authorityOverride);
  return [
    normalizeChunk({
      document_id: documentId,
      filename,
      mime_type: mimeType,
      inferred_doc_authority: authority,
      unit_type: 'section',
      unit_ref: '1',
      section_heading: extractHeading(text, filename),
      text,
      ocr_used: false,
      extraction_status: text.trim() ? EXTRACTION_STATUS.OK : EXTRACTION_STATUS.EMPTY_FILE,
    }),
  ];
}

function parseCsvDocument({ documentId, filename, mimeType, buffer, authorityOverride }) {
  const text = buffer ? buffer.toString('utf8') : '';
  const authority = classifyDocumentAuthority(filename, text, authorityOverride);
  return [
    normalizeChunk({
      document_id: documentId,
      filename,
      mime_type: mimeType,
      inferred_doc_authority: authority,
      unit_type: 'sheet',
      unit_ref: 'Sheet1',
      section_heading: extractHeading(text, filename),
      text,
      ocr_used: false,
      extraction_status: text.trim() ? EXTRACTION_STATUS.OK : EXTRACTION_STATUS.EMPTY_FILE,
    }),
  ];
}

function createStubParser(unitType, formatLabel) {
  return async ({ documentId, filename, mimeType, buffer, authorityOverride, ocrRunner }) => {
    const authority = classifyDocumentAuthority(filename, '', authorityOverride);
    if (unitType === 'page' && formatLabel === 'image') {
      const runner = ocrRunner === undefined ? defaultOcrRunner : ocrRunner;
      const ocrText = typeof runner === 'function' ? await runner({ buffer, mimeType, pageNumber: 1, filename }) : null;
      if (ocrText) {
        return [
          normalizeChunk({
            document_id: documentId,
            filename,
            mime_type: mimeType,
            inferred_doc_authority: classifyDocumentAuthority(filename, ocrText, authorityOverride),
            unit_type: 'page',
            unit_ref: '1',
            section_heading: extractHeading(ocrText, filename),
            text: ocrText,
            ocr_used: true,
            extraction_status: EXTRACTION_STATUS.OCR_USED,
          }),
        ];
      }
      return [
        normalizeChunk({
          document_id: documentId,
          filename,
          mime_type: mimeType,
          inferred_doc_authority: authority,
          unit_type: 'page',
          unit_ref: '1',
          section_heading: `${filename} (OCR Required)`,
          text: '',
          ocr_used: false,
          extraction_status: EXTRACTION_STATUS.OCR_REQUIRED,
        }),
      ];
    }

    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: authority,
        unit_type: unitType,
        unit_ref: '1',
        section_heading: `${formatLabel} adapter stub`,
        text: '',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.STUB_UNIMPLEMENTED,
      }),
    ];
  };
}

const PARSER_REGISTRY = new Map([
  ['application/pdf', parsePdfDocument],
  ['text/plain', async (ctx) => parsePlainTextDocument(ctx)],
  ['text/csv', async (ctx) => parseCsvDocument(ctx)],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', createStubParser('sheet', 'xlsx')],
  ['application/vnd.ms-excel', createStubParser('sheet', 'xls')],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', createStubParser('section', 'docx')],
  ['application/msword', createStubParser('section', 'doc')],
  ['image/png', createStubParser('page', 'image')],
  ['image/jpeg', createStubParser('page', 'image')],
  ['image/webp', createStubParser('page', 'image')],
  ['message/rfc822', createStubParser('section', 'eml')],
  ['application/vnd.ms-outlook', createStubParser('section', 'msg')],
]);

function registerDocumentParser(mimeType, parserFn) {
  if (!mimeType || typeof parserFn !== 'function') {
    throw new Error('registerDocumentParser requires a valid mimeType and parser function.');
  }
  PARSER_REGISTRY.set(String(mimeType).toLowerCase(), parserFn);
}

async function parseDocument(input, options = {}) {
  const filename = String(input?.filename || input?.fileName || 'document').split(/[/\\]/).pop() || 'document';
  const documentId = String(input?.document_id || input?.documentId || input?.id || `doc_${crypto.randomUUID()}`);
  const mimeType = resolveMimeType(input?.mime_type || input?.mimeType, filename);

  // Allow tests/callers to pass pre-parsed text directly
  if (typeof input?.text === 'string' && !input?.buffer && !input?.content) {
    const authority = classifyDocumentAuthority(filename, input.text, input?.authorityOverride);
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: authority,
        unit_type: input?.unit_type || 'page',
        unit_ref: input?.unit_ref || '1',
        section_heading: input?.section_heading || extractHeading(input.text, filename),
        text: input.text,
        ocr_used: Boolean(input?.ocr_used),
        extraction_status: input?.extraction_status || EXTRACTION_STATUS.OK,
      }),
    ];
  }

  const buffer = toBuffer(input?.buffer || input?.content);
  const parser = PARSER_REGISTRY.get(mimeType);
  if (!parser) {
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: classifyDocumentAuthority(filename, '', input?.authorityOverride),
        unit_type: 'section',
        unit_ref: '1',
        section_heading: filename,
        text: '',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.STUB_UNIMPLEMENTED,
      }),
    ];
  }

  try {
    return await parser({
      documentId,
      filename,
      mimeType,
      buffer,
      authorityOverride: input?.authorityOverride || null,
      ocrRunner: options.ocrRunner,
      pdfExtractor: options.pdfExtractor,
    });
  } catch (err) {
    logger.warn('Document parser threw an unexpected error; isolating as PARSE_ERROR', {
      filename,
      mimeType,
      error: err?.message,
    }, 'DOC_PARSER');
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: classifyDocumentAuthority(filename, '', input?.authorityOverride),
        unit_type: 'page',
        unit_ref: '1',
        section_heading: `${filename} (Parse Error)`,
        text: '',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.PARSE_ERROR,
      }),
    ];
  }
}

/**
 * Lightweight zero-dependency RFC 7578 multipart/form-data parser that works in
 * both Node.js Express and Cloudflare Workers (no native multer/busboy required).
 */
function parseMultipartBuffer(rawBuffer, contentTypeHeader) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentTypeHeader || ''));
  if (!match) return { fields: {}, files: [] };
  const boundary = match[1] || match[2];
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];

  let offset = rawBuffer.indexOf(boundaryBuf);
  while (offset !== -1) {
    const start = offset + boundaryBuf.length;
    if (rawBuffer.slice(start, start + 2).toString('utf8') === '--') break;
    const nextOffset = rawBuffer.indexOf(boundaryBuf, start);
    if (nextOffset === -1) break;

    let part = rawBuffer.slice(start, nextOffset);
    if (part.slice(0, 2).toString('utf8') === '\r\n') part = part.slice(2);
    if (part.slice(-2).toString('utf8') === '\r\n') part = part.slice(0, -2);

    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      offset = nextOffset;
      continue;
    }

    const headerText = part.slice(0, headerEnd).toString('utf8');
    const body = part.slice(headerEnd + 4);
    const dispMatch = /Content-Disposition:\s*form-data;\s*([^\r\n]+)/i.exec(headerText);
    if (dispMatch) {
      const nameMatch = /name="([^"]+)"/i.exec(dispMatch[1]);
      const fileMatch = /filename="([^"]*)"/i.exec(dispMatch[1]);
      const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerText);
      const fieldName = nameMatch ? nameMatch[1] : '';

      if (fileMatch && fileMatch[1]) {
        const filename = fileMatch[1].split(/[/\\]/).pop() || 'upload';
        files.push({
          fieldName,
          filename,
          mimeType: resolveMimeType(typeMatch ? typeMatch[1].trim() : '', filename),
          buffer: body,
          sizeBytes: body.length,
        });
      } else if (fieldName) {
        const value = body.toString('utf8');
        if (Object.prototype.hasOwnProperty.call(fields, fieldName)) {
          fields[fieldName] = Array.isArray(fields[fieldName])
            ? [...fields[fieldName], value]
            : [fields[fieldName], value];
        } else {
          fields[fieldName] = value;
        }
      }
    }

    offset = nextOffset;
  }

  return { fields, files };
}

async function readMultipartRequest(req, maxTotalBytes = MAX_MULTIPART_TOTAL_BYTES) {
  const contentType = String(req.headers?.['content-type'] || '');
  if (!/boundary=(?:"[^"]+"|[^;\s]+)/i.test(contentType)) {
    return { fields: {}, files: [] };
  }
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxTotalBytes) {
      const maxMb = Math.round(maxTotalBytes / (1024 * 1024));
      const err = new Error(`Upload payload exceeds maximum allowed batch size of ${maxMb} MB. Please scan smaller batches of 3–5 PDFs.`);
      err.statusCode = 413;
      throw err;
    }
    return parseMultipartBuffer(req.body, contentType);
  }
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxTotalBytes) {
      const maxMb = Math.round(maxTotalBytes / (1024 * 1024));
      const err = new Error(`Upload payload exceeds maximum allowed batch size of ${maxMb} MB. Please scan smaller batches of 3–5 PDFs.`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return parseMultipartBuffer(Buffer.concat(chunks), contentType);
}

module.exports = {
  DOC_AUTHORITY,
  EXTRACTION_STATUS,
  MIN_READABLE_CHARS_PER_PAGE,
  classifyDocumentAuthority,
  normalizeChunk,
  resolveMimeType,
  validateUploadFile,
  parseDocument,
  parsePdfDocument,
  parsePlainTextDocument,
  parseCsvDocument,
  registerDocumentParser,
  parseMultipartBuffer,
  readMultipartRequest,
  countReadableChars,
};
