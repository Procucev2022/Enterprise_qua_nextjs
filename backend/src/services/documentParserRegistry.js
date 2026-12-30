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
  GEMINI_CONFIG,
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
  INVALID_IMAGE: 'INVALID_IMAGE',
  IMAGE_TOO_LARGE: 'IMAGE_TOO_LARGE',
  STUB_UNIMPLEMENTED: 'STUB_UNIMPLEMENTED',
  PARSE_ERROR: 'PARSE_ERROR',
});

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const IMAGE_OCR_TIMEOUT_MS = 15000;
const MAX_INLINE_IMAGE_OCR_BYTES = Math.min(
  Number(GEMINI_CONFIG.MAX_DOCUMENT_BYTES) || 10 * 1024 * 1024,
  10 * 1024 * 1024
);
const INVALID_IMAGE_MESSAGE = 'File is not a valid JPG, PNG, or WebP image.';
const IMAGE_TOO_LARGE_MESSAGE = 'Image too large for automated scan; please upload under 10 MB or convert to PDF.';

function sniffImageMimeType(buffer) {
  if (!buffer || buffer.length < 3) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 16 &&
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.readUInt32LE(4) >= 4 &&
    buffer.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    const webpChunk = buffer.slice(12, 16).toString('ascii');
    if (webpChunk === 'VP8 ' || webpChunk === 'VP8L' || webpChunk === 'VP8X') {
      return 'image/webp';
    }
  }
  return null;
}

function isClaimedImageFile({ filename, mimeType } = {}) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return IMAGE_EXTENSIONS.has(ext) || cleanMime.startsWith('image/');
}

function sanitizePromptFilename(filename) {
  const cleaned = String(filename || 'image')
    .replace(/[\r\n\x00-\x1f\x7f"'`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'image';
}

const MIN_READABLE_CHARS_PER_PAGE = 50;
const MAX_OCR_PAGES_PER_DOC = 2;
const MAX_TEXT_PAGES_PER_DOC = 15;
const SMALL_PDF_PAGE_THRESHOLD = 5;
const SMALL_PDF_PARSE_TIMEOUT_MS = 5000;
const PDF_PARSE_TIMEOUT_MS = 12000;
const MAX_TEXT_DOC_CHARS = 30000;
const MAX_MULTIPART_TOTAL_BYTES = Math.min(ACCOUNT_DOCUMENT_MAX_BYTES * 2, 40 * 1024 * 1024);
const SCAN_LIMIT_MESSAGE = 'Scan stopped at the 60s time limit — try fewer pages or a smaller batch.';

function getRemainingBudgetMs(deadlineAt, fallbackMs = PDF_PARSE_TIMEOUT_MS) {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) return fallbackMs;
  return Math.max(0, deadlineAt - Date.now());
}

function buildTruncationReason(pagesScanned, totalPages) {
  return `Scanned first ${pagesScanned} of ${totalPages} pages within the 60s limit — manual review recommended`;
}

function capTextChars(text, filename) {
  const raw = String(text || '');
  if (raw.length <= MAX_TEXT_DOC_CHARS) {
    return { text: raw, truncated: false, truncationReason: null };
  }
  logger.warn('Text document exceeded character cap; truncating for <60s scan budget', {
    filename,
    originalChars: raw.length,
    cappedChars: MAX_TEXT_DOC_CHARS,
  }, 'DOC_PARSER');
  return {
    text: raw.slice(0, MAX_TEXT_DOC_CHARS),
    truncated: true,
    truncationReason: `Scanned first ${MAX_TEXT_DOC_CHARS} characters within the 60s limit — manual review recommended`,
  };
}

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
  truncated = false,
  pages_scanned = null,
  total_pages = null,
  truncation_reason = null,
}) {
  const cleanText = sanitizeTextForModel(text).text;
  const chunk = {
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
  if (truncated) chunk.truncated = true;
  if (typeof pages_scanned === 'number') chunk.pages_scanned = pages_scanned;
  if (typeof total_pages === 'number') chunk.total_pages = total_pages;
  if (truncation_reason) chunk.truncation_reason = truncation_reason;
  return chunk;
}

function resolveMimeType(mimeType, filename) {
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (cleanMime && cleanMime !== 'application/octet-stream') return cleanMime;
  const ext = path.extname(String(filename || '')).toLowerCase();
  return EXTENSION_TO_MIME[ext] || cleanMime || 'application/octet-stream';
}

function validateUploadFile({ filename, mimeType, sizeBytes, buffer }) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const cleanDeclaredMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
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

  const claimedImage = isClaimedImageFile({ filename, mimeType: cleanDeclaredMime });
  if (claimedImage && (cleanDeclaredMime === 'image/jpg' || allowedExt.has(ext) || allowedMimes.has(resolvedMime))) {
    // Allow non-standard image/jpg to proceed to magic-byte verification when buffer is present.
    if (buffer !== undefined && buffer !== null) {
      const buf = toBuffer(buffer);
      const sniffed = sniffImageMimeType(buf);
      if (!sniffed) {
        return {
          valid: false,
          code: 'INVALID_IMAGE',
          error: INVALID_IMAGE_MESSAGE,
          mimeType: resolvedMime,
        };
      }
      if (typeof sizeBytes === 'number' && sizeBytes > ACCOUNT_DOCUMENT_MAX_BYTES) {
        const maxMb = Math.round(ACCOUNT_DOCUMENT_MAX_BYTES / (1024 * 1024));
        return {
          valid: false,
          error: `File "${filename}" exceeds the maximum allowed size of ${maxMb} MB.`,
          mimeType: sniffed,
        };
      }
      return { valid: true, error: null, mimeType: sniffed };
    }
  }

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

async function defaultOcrRunner({ buffer, mimeType, pageNumber, filename, budgetMs }) {
  try {
    const geminiService = require('./geminiService');
    if (typeof geminiService.isConfigured !== 'function' || !geminiService.isConfigured()) {
      return null;
    }
    if (!buffer || buffer.length === 0) return null;
    if (isClaimedImageFile({ filename, mimeType }) && buffer.length > MAX_INLINE_IMAGE_OCR_BYTES) {
      logger.warn('Image exceeds inline OCR cap; skipping Gemini OCR', {
        filename,
        sizeBytes: buffer.length,
        maxInlineBytes: MAX_INLINE_IMAGE_OCR_BYTES,
      }, 'DOC_PARSER');
      return null;
    }
    const safeName = sanitizePromptFilename(filename);
    const effectiveBudgetMs = Number.isFinite(Number(budgetMs)) && Number(budgetMs) > 0
      ? Number(budgetMs)
      : IMAGE_OCR_TIMEOUT_MS;
    const base64Data = buffer.toString('base64');
    const result = await geminiService.generateJson({
      prompt: `Transcribe all legible text verbatim from "${safeName}"${pageNumber ? ` (page ${pageNumber})` : ''}. Preserve exact alphanumeric characters in GSTIN, PAN, and certificate numbers (do NOT substitute 0/O, 1/I, 5/S, or 8/B). Return strictly JSON: {"text": "..."}.`,
      inlineParts: [{ mimeType, data: base64Data }],
      label: `eval_ocr_${safeName}`,
      tier: 'fast',
      budgetMs: effectiveBudgetMs,
      perModelTimeoutMs: Math.min(IMAGE_OCR_TIMEOUT_MS, effectiveBudgetMs),
    });
    const text = result?.data?.text;
    return typeof text === 'string' && text.trim().length > 0 ? text.trim() : null;
  } catch (err) {
    logger.warn('OCR runner failed during document ingestion', { filename, pageNumber, error: err?.message }, 'DOC_PARSER');
    return null;
  }
}

async function parsePdfDocument({ documentId, filename, mimeType, buffer, authorityOverride, ocrRunner, pdfExtractor, unpdfModule, deadlineAt }) {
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

  const initialRemainingMs = getRemainingBudgetMs(deadlineAt, PDF_PARSE_TIMEOUT_MS);
  if (initialRemainingMs <= 0) {
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: classifyDocumentAuthority(filename, '', authorityOverride),
        unit_type: 'page',
        unit_ref: '1',
        section_heading: `${filename} (${SCAN_LIMIT_MESSAGE})`,
        text: '',
        ocr_used: false,
        extraction_status: EXTRACTION_STATUS.PARSE_ERROR,
        truncated: true,
        pages_scanned: 0,
        truncation_reason: SCAN_LIMIT_MESSAGE,
      }),
    ];
  }

  let pages = null;
  let totalPages = null;
  let truncated = false;
  let truncationReason = null;

  try {
    if (typeof pdfExtractor === 'function') {
      const extractTimeoutMs = Math.min(PDF_PARSE_TIMEOUT_MS, initialRemainingMs);
      const rawPages = await withTimeout(Promise.resolve(pdfExtractor(buffer)), extractTimeoutMs, `PDF extraction for ${filename}`);
      const arr = Array.isArray(rawPages) && rawPages.length > 0 ? rawPages : [''];
      totalPages = arr.length;
      if (totalPages > MAX_TEXT_PAGES_PER_DOC) {
        pages = arr.slice(0, MAX_TEXT_PAGES_PER_DOC);
        truncated = true;
        truncationReason = buildTruncationReason(pages.length, totalPages);
      } else {
        pages = arr;
      }
    } else {
      const extractTimeoutMs = Math.min(PDF_PARSE_TIMEOUT_MS, initialRemainingMs);
      const extractResult = await withTimeout(
        (async () => {
          const unpdf = unpdfModule || (await import('unpdf'));
          const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
          const pdf = await unpdf.getDocumentProxy(uint8);
          const docTotalPages = typeof pdf?.numPages === 'number' && pdf.numPages > 0 ? pdf.numPages : 1;
          const docCap = Math.min(docTotalPages, MAX_TEXT_PAGES_PER_DOC);
          const perDocTimeoutMs =
            docTotalPages <= SMALL_PDF_PAGE_THRESHOLD
              ? Math.min(SMALL_PDF_PARSE_TIMEOUT_MS, getRemainingBudgetMs(deadlineAt, SMALL_PDF_PARSE_TIMEOUT_MS))
              : Math.min(PDF_PARSE_TIMEOUT_MS, getRemainingBudgetMs(deadlineAt, PDF_PARSE_TIMEOUT_MS));
          const docDeadlineAt = Date.now() + Math.max(0, perDocTimeoutMs);

          if (typeof pdf?.getPage === 'function') {
            const collected = [];
            for (let p = 1; p <= docCap; p += 1) {
              if (p > 1 && Date.now() >= docDeadlineAt) {
                break;
              }
              const page = await pdf.getPage(p);
              const content = await page.getTextContent();
              const pageText = Array.isArray(content?.items)
                ? content.items.map((item) => (typeof item?.str === 'string' ? item.str : '')).join(' ')
                : '';
              collected.push(pageText);
            }
            const wasTruncated = collected.length < docTotalPages;
            return {
              pages: collected.length > 0 ? collected : [''],
              totalPages: docTotalPages,
              truncated: wasTruncated,
              truncationReason: wasTruncated ? buildTruncationReason(collected.length, docTotalPages) : null,
            };
          }

          const extracted = await unpdf.extractText(pdf, { mergePages: false });
          const fullList = Array.isArray(extracted?.text) ? extracted.text : [String(extracted?.text || '')];
          const sliced = fullList.slice(0, MAX_TEXT_PAGES_PER_DOC);
          const wasTruncated = fullList.length > MAX_TEXT_PAGES_PER_DOC;
          return {
            pages: sliced.length > 0 ? sliced : [''],
            totalPages: fullList.length,
            truncated: wasTruncated,
            truncationReason: wasTruncated ? buildTruncationReason(sliced.length, fullList.length) : null,
          };
        })(),
        extractTimeoutMs,
        `PDF extraction for ${filename}`
      );
      pages = extractResult.pages;
      totalPages = extractResult.totalPages;
      truncated = extractResult.truncated;
      truncationReason = extractResult.truncationReason;
    }
  } catch (err) {
    if (err?.code === 'ETIMEDOUT' && getRemainingBudgetMs(deadlineAt, PDF_PARSE_TIMEOUT_MS) <= 5) {
      return [
        normalizeChunk({
          document_id: documentId,
          filename,
          mime_type: mimeType,
          inferred_doc_authority: classifyDocumentAuthority(filename, '', authorityOverride),
          unit_type: 'page',
          unit_ref: '1',
          section_heading: `${filename} (${SCAN_LIMIT_MESSAGE})`,
          text: '',
          ocr_used: false,
          extraction_status: EXTRACTION_STATUS.PARSE_ERROR,
          truncated: true,
          pages_scanned: 0,
          truncation_reason: SCAN_LIMIT_MESSAGE,
        }),
      ];
    }
    logger.warn('PDF text extraction failed; attempting OCR fallback', { filename, error: err?.message }, 'DOC_PARSER');
    const runner = ocrRunner === undefined ? defaultOcrRunner : ocrRunner;
    const ocrBudgetMs = Math.min(PDF_PARSE_TIMEOUT_MS, getRemainingBudgetMs(deadlineAt, PDF_PARSE_TIMEOUT_MS));
    const ocrText =
      typeof runner === 'function' && ocrBudgetMs > 0
        ? await withTimeout(
            Promise.resolve(runner({ buffer, mimeType, pageNumber: null, filename })),
            ocrBudgetMs,
            `OCR for ${filename}`
          ).catch(() => null)
        : null;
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
          pages_scanned: 1,
          total_pages: 1,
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
        truncated: ocrBudgetMs <= 0,
        truncation_reason: ocrBudgetMs <= 0 ? SCAN_LIMIT_MESSAGE : null,
      }),
    ];
  }

  const pageList = Array.isArray(pages) && pages.length > 0 ? pages : [''];
  const effectiveTotalPages = typeof totalPages === 'number' && totalPages >= pageList.length ? totalPages : pageList.length;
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
      const ocrBudgetMs = Math.min(PDF_PARSE_TIMEOUT_MS, getRemainingBudgetMs(deadlineAt, PDF_PARSE_TIMEOUT_MS));
      const canRunOcr = typeof runner === 'function' && ocrAttempts < MAX_OCR_PAGES_PER_DOC && ocrBudgetMs > 0;
      if (canRunOcr) ocrAttempts += 1;
      const ocrText = canRunOcr
        ? await withTimeout(Promise.resolve(runner({ buffer, mimeType, pageNumber: pageNum, filename })), ocrBudgetMs, `OCR for ${filename} page ${pageNum}`).catch((err) => {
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
            truncated,
            pages_scanned: pageList.length,
            total_pages: effectiveTotalPages,
            truncation_reason: truncationReason,
          })
        );
      } else {
        const hitOcrCap = !canRunOcr && typeof runner === 'function' && ocrAttempts >= MAX_OCR_PAGES_PER_DOC;
        const hitBudget = !canRunOcr && ocrBudgetMs <= 0;
        chunks.push(
          normalizeChunk({
            document_id: documentId,
            filename,
            mime_type: mimeType,
            inferred_doc_authority: docAuthority,
            unit_type: 'page',
            unit_ref: String(pageNum),
            section_heading: hitBudget
              ? `Page ${pageNum} (${SCAN_LIMIT_MESSAGE})`
              : hitOcrCap
              ? `Page ${pageNum} (OCR Page Limit Reached — Manual Review Required)`
              : `Page ${pageNum} (OCR Required)`,
            text: rawText,
            ocr_used: false,
            extraction_status: EXTRACTION_STATUS.OCR_REQUIRED,
            truncated: truncated || hitBudget,
            pages_scanned: pageList.length,
            total_pages: effectiveTotalPages,
            truncation_reason: hitBudget ? SCAN_LIMIT_MESSAGE : truncationReason,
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
        truncated,
        pages_scanned: pageList.length,
        total_pages: effectiveTotalPages,
        truncation_reason: truncationReason,
      })
    );
  }

  return chunks;
}

function parsePlainTextDocument({ documentId, filename, mimeType, buffer, authorityOverride }) {
  const rawText = buffer ? buffer.toString('utf8') : '';
  const { text, truncated, truncationReason } = capTextChars(rawText, filename);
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
      extraction_status: rawText.trim() ? EXTRACTION_STATUS.OK : EXTRACTION_STATUS.EMPTY_FILE,
      truncated,
      truncation_reason: truncationReason,
    }),
  ];
}

function parseCsvDocument({ documentId, filename, mimeType, buffer, authorityOverride }) {
  const rawText = buffer ? buffer.toString('utf8') : '';
  const { text, truncated, truncationReason } = capTextChars(rawText, filename);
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
      extraction_status: rawText.trim() ? EXTRACTION_STATUS.OK : EXTRACTION_STATUS.EMPTY_FILE,
      truncated,
      truncation_reason: truncationReason,
    }),
  ];
}

function createStubParser(unitType, formatLabel) {
  return async ({ documentId, filename, mimeType, buffer, authorityOverride, ocrRunner, deadlineAt }) => {
    const authority = classifyDocumentAuthority(filename, '', authorityOverride);
    if (unitType === 'page' && formatLabel === 'image') {
      if (buffer && buffer.length > MAX_INLINE_IMAGE_OCR_BYTES) {
        return [
          normalizeChunk({
            document_id: documentId,
            filename,
            mime_type: mimeType,
            inferred_doc_authority: authority,
            unit_type: 'page',
            unit_ref: '1',
            section_heading: `${filename} (${IMAGE_TOO_LARGE_MESSAGE})`,
            text: '',
            ocr_used: false,
            extraction_status: EXTRACTION_STATUS.IMAGE_TOO_LARGE,
            truncation_reason: IMAGE_TOO_LARGE_MESSAGE,
          }),
        ];
      }
      if (ocrRunner === undefined && buffer && buffer.length > 0 && !sniffImageMimeType(buffer)) {
        return [
          normalizeChunk({
            document_id: documentId,
            filename,
            mime_type: mimeType,
            inferred_doc_authority: authority,
            unit_type: 'page',
            unit_ref: '1',
            section_heading: `${filename} (${INVALID_IMAGE_MESSAGE})`,
            text: '',
            ocr_used: false,
            extraction_status: EXTRACTION_STATUS.INVALID_IMAGE,
            truncation_reason: INVALID_IMAGE_MESSAGE,
          }),
        ];
      }
      const ocrBudgetMs = Math.min(IMAGE_OCR_TIMEOUT_MS, getRemainingBudgetMs(deadlineAt, IMAGE_OCR_TIMEOUT_MS));
      if (ocrBudgetMs <= 0) {
        return [
          normalizeChunk({
            document_id: documentId,
            filename,
            mime_type: mimeType,
            inferred_doc_authority: authority,
            unit_type: 'page',
            unit_ref: '1',
            section_heading: `${filename} (${SCAN_LIMIT_MESSAGE})`,
            text: '',
            ocr_used: false,
            extraction_status: EXTRACTION_STATUS.OCR_REQUIRED,
            truncated: true,
            truncation_reason: SCAN_LIMIT_MESSAGE,
          }),
        ];
      }
      const runner = ocrRunner === undefined ? defaultOcrRunner : ocrRunner;
      const safeName = sanitizePromptFilename(filename);
      const ocrText = typeof runner === 'function'
        ? await withTimeout(
            Promise.resolve(runner({ buffer, mimeType, pageNumber: 1, filename, budgetMs: ocrBudgetMs })),
            ocrBudgetMs,
            `Image OCR for ${safeName}`
          ).catch((err) => {
            logger.warn('Image OCR attempt failed or timed out; falling back to OCR_REQUIRED', {
              filename: safeName,
              error: err?.message,
              budgetMs: ocrBudgetMs,
            }, 'DOC_PARSER');
            return null;
          })
        : null;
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
    const capped = capTextChars(input.text, filename);
    const authority = classifyDocumentAuthority(filename, capped.text, input?.authorityOverride);
    return [
      normalizeChunk({
        document_id: documentId,
        filename,
        mime_type: mimeType,
        inferred_doc_authority: authority,
        unit_type: input?.unit_type || 'page',
        unit_ref: input?.unit_ref || '1',
        section_heading: input?.section_heading || extractHeading(capped.text, filename),
        text: capped.text,
        ocr_used: Boolean(input?.ocr_used),
        extraction_status: input?.extraction_status || EXTRACTION_STATUS.OK,
        truncated: capped.truncated,
        truncation_reason: capped.truncationReason,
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
    const parseStartMs = Date.now();
    const chunks = await parser({
      documentId,
      filename,
      mimeType,
      buffer,
      authorityOverride: input?.authorityOverride || null,
      ocrRunner: options.ocrRunner,
      pdfExtractor: options.pdfExtractor,
      unpdfModule: options.unpdfModule,
      deadlineAt: options.deadlineAt,
    });
    const ocrUsed = chunks.some((c) => Boolean(c?.ocr_used));
    const charsExtracted = chunks.reduce((sum, c) => sum + String(c?.text || '').length, 0);
    const extractionMethod = ocrUsed
      ? 'ocr'
      : mimeType === 'application/pdf'
      ? (typeof options.pdfExtractor === 'function' ? 'custom_pdf_extractor' : 'unpdf')
      : chunks[0]?.extraction_status === EXTRACTION_STATUS.STUB_UNIMPLEMENTED
      ? 'stub'
      : 'text';
    logger.info('Document parse completed', {
      filename,
      mimeType,
      parse_ms: Date.now() - parseStartMs,
      extraction_method: extractionMethod,
      pages_scanned: chunks[0]?.pages_scanned ?? chunks.length,
      chars_extracted: charsExtracted,
      ocr_used: ocrUsed,
      extraction_status: chunks[0]?.extraction_status || EXTRACTION_STATUS.OK,
    }, 'DOC_PARSER');
    return chunks;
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
  MAX_OCR_PAGES_PER_DOC,
  MAX_TEXT_PAGES_PER_DOC,
  SMALL_PDF_PAGE_THRESHOLD,
  SMALL_PDF_PARSE_TIMEOUT_MS,
  PDF_PARSE_TIMEOUT_MS,
  MAX_TEXT_DOC_CHARS,
  MAX_INLINE_IMAGE_OCR_BYTES,
  IMAGE_OCR_TIMEOUT_MS,
  INVALID_IMAGE_MESSAGE,
  IMAGE_TOO_LARGE_MESSAGE,
  SCAN_LIMIT_MESSAGE,
  withTimeout,
  getRemainingBudgetMs,
  sniffImageMimeType,
  isClaimedImageFile,
  sanitizePromptFilename,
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
