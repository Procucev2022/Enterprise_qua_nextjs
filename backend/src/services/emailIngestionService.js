// ==============================================================================
// EMAIL-TO-RFQ INGESTION
// ==============================================================================
// Turns a real email message into the input POST /api/rfqs/extract already
// accepts, so an emailed requisition runs through exactly the same Gemini
// extraction, normalisation and taxonomy classification as one uploaded through
// the web portal. Nothing about the downstream pipeline changes.
//
// This module deliberately knows nothing about where the message came from. It
// parses a byte buffer, which is what an uploaded `.eml` gives us today and what
// a mailbox poller would give us later — the transport can be added without
// touching any of the logic here.
//
// WHAT IT DOES NOT DO: it does not parse spreadsheet attachments. `xlsx` is not a
// backend dependency on purpose. Its published advisories are prototype-pollution
// class, and an inbound mailbox would be feeding it attacker-controlled workbooks;
// that is a much worse position than the browser parsing a file the buyer chose
// themselves. A workbook attachment is reported by name so the buyer is told to
// send it through the BOQ upload tab, which flattens it client-side.
// ==============================================================================

const { logger } = require('./loggerService');
const { EMAIL_INGESTION_CONFIG, EMAIL_INGESTION_STATUS } = require('../config/constants');
const { sanitizeTextForModel } = require('./documentTextSanitizer');

/** True when the file name looks like a message container this module handles. */
function isEmailFileName(fileName) {
  return EMAIL_INGESTION_CONFIG.EML_PATTERN.test(String(fileName || '').trim());
}

/**
 * True for Outlook's proprietary `.msg`.
 *
 * `.msg` is a Compound File Binary container, not RFC822, and mailparser cannot
 * read it. It is detected explicitly so the buyer gets told to export the message
 * as `.eml` instead of watching a silent failure — which is what happened before,
 * because the wizard's file picker offered `.msg` and then handed the bytes to
 * Gemini labelled `application/pdf`.
 */
function isOutlookMsgFileName(fileName) {
  return EMAIL_INGESTION_CONFIG.MSG_PATTERN.test(String(fileName || '').trim());
}

/** Collapse a mailparser address object into a bare lowercase address. */
function firstAddress(addressObject) {
  const entry = addressObject && Array.isArray(addressObject.value) ? addressObject.value[0] : null;
  const address = entry && typeof entry.address === 'string' ? entry.address.trim() : '';
  return address.toLowerCase();
}

/** Display name for an address, falling back to the local part of the address. */
function firstAddressName(addressObject, fallbackAddress) {
  const entry = addressObject && Array.isArray(addressObject.value) ? addressObject.value[0] : null;
  const name = entry && typeof entry.name === 'string' ? entry.name.trim() : '';
  if (name) return name;
  return fallbackAddress ? fallbackAddress.split('@')[0] : '';
}

/**
 * Strip a quoted reply chain and signature block off the body.
 *
 * A forwarded requisition usually carries the whole thread beneath it. Feeding
 * that to the extractor pulls line items out of older revisions of the same
 * enquiry, so only the top-most message is kept.
 */
function stripQuotedReplies(text) {
  const lines = String(text || '').split(/\r?\n/);
  const cutAt = lines.findIndex((line) => EMAIL_INGESTION_CONFIG.QUOTE_MARKERS.some((marker) => marker.test(line)));
  const kept = cutAt === -1 ? lines : lines.slice(0, cutAt);
  return kept.join('\n').trim();
}

/**
 * Flatten an HTML body to text, preserving row and cell structure.
 *
 * Cells are joined with " | " to match the layout the extraction prompt describes
 * for flattened spreadsheets, so a BOQ in an HTML table reads the same way to the
 * extractor as one from an uploaded workbook.
 */
function flattenHtmlBody(html) {
  if (!html) return '';

  let cleaned = String(html).replace(/<\s*(script|style)[\s\S]*?<\s*\/\s*\1\s*>/gi, '');

  // 1. Extract each HTML table into a collision-safe placeholder BEFORE stripping
  //    remaining non-table tags. Previously, `&lt;` inside a table cell (e.g.
  //    "moisture content &lt; 1%") was decoded to literal `<` inside step 1, and
  //    step 2's `/<[^>]+>/g` then swallowed the rest of the row, subsequent rows,
  //    and text up to the next `>` in the HTML below the table.
  const extractedTables = [];
  cleaned = cleaned.replace(/<table\b[^>]*>([\s\S]*?)(?:<\/table>|$)/gi, (match, tableBody) => {
    const rowRegex = /<tr\b[^>]*>([\s\S]*?)(?=<\/tr>|<tr\b|<\/table>|$)/gi;
    const cellRegex = /<t[dh]\b[^>]*>([\s\S]*?)(?=<\/t[dh]>|<t[dh]\b|<\/tr>|<tr\b|<\/table>|$)/gi;

    const parsedRows = [];
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tableBody)) !== null) {
      const rowContent = rowMatch[1];
      const cells = [];
      let cellMatch;
      while ((cellMatch = cellRegex.exec(rowContent)) !== null) {
        const cleanCell = cellMatch[1]
          .replace(/<[a-zA-Z/!?][^>]*>/g, ' ')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/&quot;/gi, '"')
          .replace(/&#39;/gi, "'")
          .replace(/&apos;/gi, "'")
          .replace(/&amp;/gi, '&')
          .replace(/\s+/g, ' ')
          .trim();
        cells.push(cleanCell);
      }
      if (cells.some((c) => c.length > 0)) {
        parsedRows.push(cells.join(' | '));
      }
    }

    if (parsedRows.length === 0) return '';
    const idx = extractedTables.length;
    extractedTables.push(parsedRows.join('\n'));
    return `\n\n\u0000PROCUCEV_TABLE_${idx}\u0000\n\n`;
  });

  // 2. Format remaining non-table HTML (strip valid tags BEFORE decoding entities;
  //    match `<[a-zA-Z/!?]` so literal `< 1%` or `<30` operators are never eaten).
  cleaned = cleaned
    .replace(/<\s*(br|\/p|\/div|\/h[1-6]|\/li)\s*\/?>/gi, '\n')
    .replace(/<[a-zA-Z/!?][^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/^\s+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // 3. Restore pre-flattened table blocks with a function replacer so `$&` / `$$`
  //    inside prices or cells are preserved verbatim.
  cleaned = cleaned.replace(/\u0000PROCUCEV_TABLE_(\d+)\u0000/g, (_m, idxStr) => extractedTables[Number(idxStr)] || '');

  return cleaned;
}

/**
 * Best available plain-text body.
 *
 * mailparser synthesises `text` from the HTML part when a message has no text
 * part, but that conversion drops table cell boundaries — "ACB 630A 4 Pole3 Nos"
 * instead of "ACB 630A 4 Pole | 3 Nos". A BOQ is precisely what arrives in a
 * table, and the quantity is what gets lost, so a table in the HTML wins over
 * mailparser's own flattening. Anything else prefers the authored text part.
 */
function resolveBodyText(parsed) {
  const html = typeof parsed.html === 'string' ? parsed.html : '';
  const hasTabularMarkup = /<\s*table/i.test(html);
  if (!hasTabularMarkup && parsed.text && parsed.text.trim()) return parsed.text;
  if (html) return flattenHtmlBody(html);
  return typeof parsed.text === 'string' ? parsed.text : '';
}

const EXPLICIT_SIGNATURE_ICON_PATTERN =
  /^(?:logo\d*|signature\d*|banner\d*|icon\d*|footer\d*|header\d*|outlook\w*|spacer\w*|facebook|twitter|linkedin|instagram|youtube)\./i;
const MIN_BODY_IMAGE_BYTES = 2048;

/**
 * True when an inline/CID image in the email body is a meaningful image
 * (e.g. requirement screenshot, labeled product photo, or diagram) rather
 * than a tiny tracking pixel or small footer signature/social icon.
 */
function isBodyImageAttachment(attachment) {
  if (!attachment) return false;
  const disposition = String(attachment.contentDisposition || '').toLowerCase();
  const contentType = String(attachment.contentType || '').toLowerCase();
  const fileName = String(attachment.filename || attachment.fileName || '').trim().toLowerCase();
  const cid = String(attachment.cid || '').trim();
  const isRelated = Boolean(attachment.related);
  const size = Number(attachment.size || (attachment.content && attachment.content.length) || 0);

  if (!contentType.startsWith('image/')) return false;
  if (!(disposition === 'inline' || isRelated || cid.length > 0)) return false;
  if (size > 0 && size < MIN_BODY_IMAGE_BYTES) return false;
  if (
    size > 0 &&
    size <= EMAIL_INGESTION_CONFIG.SIGNATURE_IMAGE_MAX_BYTES &&
    fileName &&
    EXPLICIT_SIGNATURE_ICON_PATTERN.test(fileName)
  ) {
    return false;
  }
  return true;
}

/**
 * Detect whether an attachment is an inline email signature graphic, company logo,
 * tracking pixel, or social icon, rather than an intentional procurement document.
 */
function isSignatureAttachment(attachment) {
  if (!attachment) return false;
  const disposition = String(attachment.contentDisposition || '').toLowerCase();
  const contentType = String(attachment.contentType || '').toLowerCase();
  const fileName = String(attachment.filename || attachment.fileName || '').trim().toLowerCase();
  const cid = String(attachment.cid || '').trim();
  const isRelated = Boolean(attachment.related);
  const size = Number(attachment.size || (attachment.content && attachment.content.length) || 0);

  if (contentType.startsWith('image/')) {
    if (disposition === 'inline' || isRelated || cid.length > 0) {
      return true;
    }
    const signaturePattern = EMAIL_INGESTION_CONFIG.SIGNATURE_FILE_NAME_PATTERN;
    const maxSignatureBytes = EMAIL_INGESTION_CONFIG.SIGNATURE_IMAGE_MAX_BYTES;
    if (size > 0 && size <= maxSignatureBytes && fileName && signaturePattern.test(fileName)) {
      return true;
    }
  }

  return false;
}

/**
 * Classify an attachment into how it can contribute to extraction.
 *
 * - `signature` email footer logo or inline image; excluded from documents and model
 * - `text`   decoded inline and appended to the document text
 * - `inline` handed to Gemini as base64 (it reads PDFs and images natively)
 * - `manual` recognised but unreadable here; reported by name
 */
function classifyAttachment(attachment) {
  if (isSignatureAttachment(attachment)) return 'signature';
  const contentType = String(attachment.contentType || '').toLowerCase();
  if (EMAIL_INGESTION_CONFIG.TEXT_ATTACHMENT_MIME_TYPES.includes(contentType)) return 'text';
  if (EMAIL_INGESTION_CONFIG.INLINE_ATTACHMENT_MIME_TYPES.includes(contentType)) return 'inline';
  return 'manual';
}

/** Extract list of lowercase email addresses from mailparser address object. */
function extractCcAddresses(addressObject) {
  if (!addressObject) return [];
  if (Array.isArray(addressObject)) {
    return addressObject
      .map((entry) => {
        if (!entry) return '';
        if (typeof entry === 'string') return entry.trim().toLowerCase();
        if (typeof entry === 'object') return (entry.address || entry.value || '').trim().toLowerCase();
        return '';
      })
      .filter(Boolean);
  }
  if (Array.isArray(addressObject.value)) {
    return addressObject.value
      .map((entry) => (entry && typeof entry.address === 'string' ? entry.address.trim().toLowerCase() : (entry && typeof entry.value === 'string' ? entry.value.trim().toLowerCase() : '')))
      .filter(Boolean);
  }
  if (typeof addressObject.text === 'string') {
    return addressObject.text
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);
  }
  if (typeof addressObject === 'string') {
    return addressObject
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

function headerText(headers, name) {
  if (!headers || typeof headers.get !== 'function') return '';
  const value = headers.get(name);
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(' ');
  if (typeof value === 'object') return value.text || value.value || JSON.stringify(value);
  return String(value);
}

/** Extract normalized email addresses from single or repeated header entries. */
function extractHeaderAddresses(headers, name) {
  if (!headers || typeof headers.get !== 'function') return [];
  const raw = headers.get(name);
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const text = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? (item.text || item.address || (Array.isArray(item.value) ? item.value.map((v) => v && v.address).filter(Boolean).join(',') : '')) : String(item || ''));
    for (const part of String(text || '').split(/[,;]+/)) {
      const bracketMatch = part.match(/<\s*([^<>]+)\s*>/);
      const addr = (bracketMatch ? bracketMatch[1] : part).trim().toLowerCase();
      if (addr && addr.includes('@') && !seen.has(addr)) {
        seen.add(addr);
        out.push(addr);
      }
    }
  }
  return out;
}

/**
 * Why a message was machine-generated, or null for mail a person sent.
 *
 * Decided from the standard headers automated senders set (RFC 3834
 * Auto-Submitted, Precedence, mailing-list headers, Microsoft's
 * X-Auto-Response-Suppress). An automatic reply must never be sent to such a
 * message: confirmed live, replying to newsletters and to an auto-forwarding
 * mailbox produced thousands of notices a day and exhausted the sending quota
 * that OTP mail depends on.
 */
function detectAutomatedMessage(headers) {
  const autoSubmitted = headerText(headers, 'auto-submitted').trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return `auto-submitted: ${autoSubmitted}`;
  const precedence = headerText(headers, 'precedence').trim().toLowerCase();
  if (['bulk', 'list', 'junk', 'auto_reply'].includes(precedence)) return `precedence: ${precedence}`;
  // mailparser folds every List-* header into one `list` entry ({ unsubscribe, id, ... }).
  if (headerText(headers, 'list') || headerText(headers, 'list-unsubscribe') || headerText(headers, 'list-id')) return 'mailing list';
  const suppress = headerText(headers, 'x-auto-response-suppress').toLowerCase();
  if (/\b(all|autoreply|oof)\b/.test(suppress)) return `x-auto-response-suppress: ${suppress}`;
  if (headerText(headers, 'x-autoreply') || headerText(headers, 'x-autorespond')) return 'auto-responder';
  return null;
}

function referencesText(value) {
  if (Array.isArray(value)) return value.join(' ');
  return typeof value === 'string' ? value : '';
}

/** Decode Quoted-Printable encoded string */
function decodeQuotedPrintable(text, charset = 'utf-8') {
  const binary = String(text || '')
    .replace(/_/g, ' ')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  try {
    const isLatin1 = /latin1|iso-8859|windows-1252/i.test(charset);
    return Buffer.from(binary, 'binary').toString(isLatin1 ? 'latin1' : 'utf8');
  } catch {
    return binary;
  }
}

/** Decode Base64 encoded string */
function decodeBase64(text, charset = 'utf-8') {
  try {
    const isLatin1 = /latin1|iso-8859|windows-1252/i.test(charset);
    return Buffer.from(String(text || ''), 'base64').toString(isLatin1 ? 'latin1' : 'utf8');
  } catch {
    return String(text || '');
  }
}

/**
 * Decode RFC 2047 MIME encoded words (=?charset?[B|Q]?encoded?=) in an email subject or header.
 */
function decodeRfc2047(text) {
  if (!text || typeof text !== 'string') return '';
  // Collapse whitespace between adjacent encoded words as per RFC 2047 section 6.2
  const joined = text.replace(/(=\?[^?]+\?[bBqQ]\?[^?]+\?=)\s+(=\?[^?]+\?[bBqQ]\?[^?]+\?=)/g, '$1$2');
  return joined.replace(/=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/gi, (match, charset, encoding, payload) => {
    const enc = encoding.toUpperCase();
    if (enc === 'B') {
      return decodeBase64(payload, charset);
    }
    if (enc === 'Q') {
      return decodeQuotedPrintable(payload, charset);
    }
    return match;
  });
}

/**
 * Decode common HTML entities.
 */
function decodeHtmlEntities(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

/**
 * Safely decodes encoded headers, HTML entities, and normalizes leading/trailing/multiple whitespace.
 * Capped at 200 characters to comply with RFQ title validation.
 */
function decodeAndNormalizeEmailSubject(rawSubject) {
  if (rawSubject === undefined || rawSubject === null) return '';
  const str = String(rawSubject);
  const decoded = decodeHtmlEntities(decodeRfc2047(str));
  let normalized = decoded.replace(/[\r\n\t\s]+/g, ' ').trim();
  if (normalized.length > 200) {
    normalized = `${normalized.slice(0, 199).trimEnd()}…`;
  }
  return normalized;
}

/**
 * Resolves the RFQ title from an email subject line.
 * An empty or missing subject returns `fallback` (blank by default), so the caller
 * decides what an untitled email is called. No generic title is invented here.
 */
function resolveEmailRfqTitle(rawSubject, fallback = '') {
  const normalized = decodeAndNormalizeEmailSubject(rawSubject);
  return normalized || fallback || '';
}

const DATA_URI_IMAGE_PATTERN = /<img\b[^>]*\bsrc=["'](data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+))["'][^>]*>/gi;

/**
 * Extracts embedded base64 data-URI images (`<img src="data:image/...;base64,...">`)
 * from HTML email bodies so pasted requirement screenshots without CID parts
 * still reach Gemini extraction.
 */
function extractDataUriBodyImages(bodyHtml, remainingSlots) {
  if (!bodyHtml || remainingSlots <= 0) return [];
  const extracted = [];
  const regex = new RegExp(DATA_URI_IMAGE_PATTERN.source, 'gi');
  let match;
  let index = 1;
  while ((match = regex.exec(bodyHtml)) !== null && extracted.length < remainingSlots) {
    const rawMime = match[2].toLowerCase();
    const contentType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    const base64Payload = match[3].replace(/\s+/g, '');
    const buffer = Buffer.from(base64Payload, 'base64');
    if (buffer.length < MIN_BODY_IMAGE_BYTES) continue;
    const ext = contentType.split('/')[1];
    extracted.push({
      fileName: `body-image-${index}.${ext}`,
      contentType,
      size: buffer.length,
      role: 'inline',
      isBodyImage: true,
      content: buffer,
    });
    index += 1;
  }
  return extracted;
}

/**
 * Parse a raw RFC822 message.
 *
 * Returns a plain description of the message. Throws nothing for a malformed
 * body — mailparser is tolerant and yields empty fields instead, which the caller
 * turns into a NO_CONTENT outcome.
 */
async function parseEmailMessage(rawBuffer) {
  // Required here rather than at module scope: mailparser's charset tables
  // cost ~175ms of Worker startup CPU, and only inbound mail needs them.
  const { simpleParser } = require('mailparser');
  const parsed = await simpleParser(rawBuffer, { skipImageLinks: true });

  const fromAddress = firstAddress(parsed.from);
  const bodyHtml = typeof parsed.html === 'string' ? parsed.html : '';
  const attachments = (parsed.attachments || [])
    .filter((attachment) => attachment && attachment.content)
    .slice(0, EMAIL_INGESTION_CONFIG.MAX_ATTACHMENTS)
    .map((attachment) => {
      const isBodyImage = isBodyImageAttachment(attachment);
      return {
        fileName: String(attachment.filename || 'attachment').trim(),
        contentType: String(attachment.contentType || 'application/octet-stream').toLowerCase(),
        size: attachment.content.length,
        role: isBodyImage ? 'inline' : classifyAttachment(attachment),
        ...(isBodyImage ? { isBodyImage: true } : {}),
        content: attachment.content,
      };
    });
  const dataUriImages = extractDataUriBodyImages(
    bodyHtml,
    Math.max(0, EMAIL_INGESTION_CONFIG.MAX_ATTACHMENTS - attachments.length)
  );
  if (dataUriImages.length > 0) {
    attachments.push(...dataUriImages);
  }

  const rawSubject = (parsed && typeof parsed.subject === 'string' && parsed.subject.trim())
    ? parsed.subject
    : (headerText(parsed && parsed.headers, 'subject') || '');
  const subject = decodeAndNormalizeEmailSubject(rawSubject);
  const rawBodyText = resolveBodyText(parsed);

  return {
    messageId: String(parsed.messageId || '').trim(),
    subject,
    fromAddress,
    fromName: firstAddressName(parsed.from, fromAddress),
    toAddress: firstAddress(parsed.to),
    toAddresses: extractCcAddresses(parsed.to),
    deliveredTo: extractHeaderAddresses(parsed.headers, 'delivered-to'),
    originalTo: extractHeaderAddresses(parsed.headers, 'x-original-to'),
    cc: extractCcAddresses(parsed.cc),
    ccAddresses: extractCcAddresses(parsed.cc),
    sentAt: parsed.date instanceof Date ? parsed.date.toISOString() : null,
    bodyText: stripQuotedReplies(rawBodyText),
    rawBodyText,
    bodyHtml,
    attachments,
    // Threading headers: a vendor reply to an RFQ invite names the RFQ here
    // even when the vendor rewrote the subject.
    inReplyTo: String(parsed.inReplyTo || '').trim(),
    references: referencesText(parsed.references),
    automatedReason: detectAutomatedMessage(parsed.headers),
    isProcucevSystemMessage: headerText(parsed.headers, 'x-procucev-system').trim() === '1',
  };
}

/**
 * Compose the text handed to the extractor.
 *
 * Subject and sender are included because they routinely carry the project name
 * and the requesting site, which the extractor uses for the RFQ title when the
 * body itself only lists parts.
 */
function buildDocumentText(message) {
  const sections = [];
  if (message.subject) sections.push(`SUBJECT: ${message.subject}`);
  if (message.fromAddress) {
    sections.push(`FROM: ${message.fromName ? `${message.fromName} <${message.fromAddress}>` : message.fromAddress}`);
  }
  if (message.sentAt) sections.push(`SENT: ${message.sentAt}`);
  if (message.bodyText) sections.push(`\nBODY:\n${message.bodyText}`);

  message.attachments
    .filter((attachment) => attachment.role === 'text')
    .forEach((attachment) => {
      const decoded = sanitizeTextForModel(
        attachment.content.toString('utf8'),
        EMAIL_INGESTION_CONFIG.MAX_TEXT_ATTACHMENT_CHARS
      ).text.trim();
      if (decoded) sections.push(`\nATTACHMENT: ${attachment.fileName}\n${decoded}`);
    });

  return sections.join('\n').trim();
}

/**
 * Prepare an email for extraction.
 *
 * Resolves to `{ status, message?, extractionInput?, unreadableAttachments? }`.
 * A refusal is an expected outcome rather than an error: the wizard turns each
 * status into copy that names the recovery path.
 */
async function prepareEmailForExtraction({ fileName, content }) {
  if (isOutlookMsgFileName(fileName)) {
    return { status: EMAIL_INGESTION_STATUS.OUTLOOK_MSG_UNSUPPORTED };
  }
  if (!isEmailFileName(fileName)) {
    return { status: EMAIL_INGESTION_STATUS.NOT_AN_EMAIL };
  }

  // Not wrapped in a try: base64 decoding does not throw on malformed input, it
  // discards the invalid characters. A body that decodes to nothing usable is
  // caught by the length check below and, failing that, by the parse itself.
  const rawBuffer = Buffer.from(String(content || ''), 'base64');
  if (rawBuffer.length === 0) {
    return { status: EMAIL_INGESTION_STATUS.NO_CONTENT };
  }
  if (rawBuffer.length > EMAIL_INGESTION_CONFIG.MAX_BYTES) {
    return { status: EMAIL_INGESTION_STATUS.TOO_LARGE };
  }

  let message;
  try {
    // Called through the module object, like viewModule in db/view.js, so the
    // parse stays substitutable in tests rather than being bound at import time.
    message = await emailIngestion.parseEmailMessage(rawBuffer);
  } catch (err) {
    logger.warn('Email message could not be parsed', { fileName, error: err.message }, 'EMAIL_INGESTION');
    return { status: EMAIL_INGESTION_STATUS.UNREADABLE };
  }

  const documentText = buildDocumentText(message);
  // A PDF requisition attached to a covering note is the common shape, so the
  // first non-image natively readable attachment (or first inline attachment)
  // is passed as primary inlineData, and any additional inline/body images are
  // passed via additionalInlineParts so Gemini can parse requirement screenshots.
  const inlineAttachments = message.attachments.filter((attachment) => attachment.role === 'inline');
  const inlineAttachment =
    inlineAttachments.find((attachment) => !String(attachment.contentType || '').startsWith('image/')) ||
    inlineAttachments[0];
  const additionalInlineParts = inlineAttachments
    .filter((attachment) => attachment !== inlineAttachment && attachment.content)
    .slice(0, 5)
    .map((attachment) => ({
      fileName: attachment.fileName,
      mimeType: attachment.contentType,
      inlineData: attachment.content.toString('base64'),
    }));
  const unreadableAttachments = message.attachments
    .filter((attachment) => attachment.role === 'manual')
    .map((attachment) => attachment.fileName);

  // Headers alone are not extractable. `documentText` always carries the subject
  // and sender, so testing it for emptiness would call a message with nothing but
  // headers ready and then send a guaranteed-fruitless request to the extractor.
  const hasExtractableContent =
    !!message.bodyText ||
    !!inlineAttachment ||
    message.attachments.some((attachment) => attachment.role === 'text');

  const buildPreparedMessage = () => ({
    messageId: message.messageId,
    subject: message.subject,
    fromAddress: message.fromAddress,
    fromName: message.fromName,
    toAddress: message.toAddress,
    toAddresses: message.toAddresses || (message.toAddress ? [message.toAddress] : []),
    deliveredTo: message.deliveredTo || [],
    originalTo: message.originalTo || [],
    cc: message.cc || [],
    ccAddresses: message.ccAddresses || message.cc || [],
    sentAt: message.sentAt,
    bodyText: message.bodyText || '',
    rawBodyText: message.rawBodyText || message.bodyText || '',
    bodyHtml: message.bodyHtml || '',
    attachments: message.attachments || [],
    attachmentNames: message.attachments.map((attachment) => attachment.fileName),
    inReplyTo: message.inReplyTo || '',
    references: message.references || '',
    automatedReason: message.automatedReason || null,
    isProcucevSystemMessage: Boolean(message.isProcucevSystemMessage),
  });

  if (!hasExtractableContent) {
    const hasDocumentAttachments = message.attachments.some((attachment) => attachment && attachment.role !== 'signature');
    return {
      status: EMAIL_INGESTION_STATUS.NO_CONTENT,
      unreadableAttachments,
      ...(hasDocumentAttachments ? { message: buildPreparedMessage() } : {}),
    };
  }

  logger.info(
    `Email prepared for extraction: ${message.attachments.length} attachment(s)`,
    {
      fileName,
      fromAddress: message.fromAddress,
      hasBody: !!message.bodyText,
      inlineAttachment: inlineAttachment ? inlineAttachment.fileName : null,
      unreadableAttachments,
    },
    'EMAIL_INGESTION'
  );

  return {
    status: EMAIL_INGESTION_STATUS.READY,
    message: buildPreparedMessage(),
    extractionInput: {
      fileName,
      documentText: documentText || undefined,
      ...(inlineAttachment
        ? {
            inlineData: inlineAttachment.content.toString('base64'),
            mimeType: inlineAttachment.contentType,
          }
        : {}),
      ...(additionalInlineParts.length > 0 ? { additionalInlineParts } : {}),
    },
    unreadableAttachments,
  };
}

// Mutable holder so a test can swap `parseEmailMessage` without re-requiring the
// module, and so prepareEmailForExtraction resolves it at call time.
const emailIngestion = {
  isEmailFileName,
  isOutlookMsgFileName,
  stripQuotedReplies,
  flattenHtmlBody,
  resolveBodyText,
  isSignatureAttachment,
  isBodyImageAttachment,
  classifyAttachment,
  buildDocumentText,
  parseEmailMessage,
  prepareEmailForExtraction,
  extractCcAddresses,
  extractHeaderAddresses,
  detectAutomatedMessage,
  decodeQuotedPrintable,
  decodeBase64,
  decodeRfc2047,
  decodeHtmlEntities,
  decodeAndNormalizeEmailSubject,
  resolveEmailRfqTitle,
};

module.exports = emailIngestion;
