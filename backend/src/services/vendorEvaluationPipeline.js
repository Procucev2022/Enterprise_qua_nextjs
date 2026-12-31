/**
 * 3-Stage Hybrid Vendor Evaluation & Document Matching Pipeline
 *
 * Stage A: Deterministic Vendor Identity Gate (GSTIN/PAN/name/domain regex)
 * Stage B: Targeted Chunk Retrieval (section/page-aware splitting + top-K per module)
 * Stage C: Grounded LLM Extraction (prompt v2.0) + Deterministic Verification & Scoring
 *
 * Hard guarantee: zero LLM arithmetic. All weighted scores, coverage %,
 * contradiction counts, expiry enforcement, quote checks, and pass/fail
 * statuses are computed deterministically here.
 */

const crypto = require('crypto');
const {
  DEFAULT_RUBRIC_VERSION,
  DEFAULT_THRESHOLD_CONFIG_VERSION,
  getRubric,
  getThresholdConfig,
  getCriterionRawMax,
  computeWeightedScore,
  isNotApplicableValue,
  isCriterionNotApplicable,
  computeRubricMeta,
  resolveQualificationStatus,
  buildPromptRubricCriteria,
  parseAdvancePaymentRawScore,
  parseDefectRatePercent,
  mapDefectPercentToRawScore,
  parseTurnoverInCrores,
  mapTurnoverCroresToRawScore,
  formatSelectionCapNote,
  appendSelectionCapNote,
} = require('../config/evaluationRubricRegistry');
const {
  EVAL_PROMPT_VERSION,
  VENDOR_EVALUATION_SYSTEM_PROMPT_V2,
} = require('../prompts/vendorEvaluationPrompt.v2');
const { EXTRACTION_STATUS, INVALID_IMAGE_MESSAGE, IMAGE_TOO_LARGE_MESSAGE, SCAN_LIMIT_MESSAGE, withTimeout } = require('./documentParserRegistry');
const { logger } = require('./loggerService');

const MAX_SCAN_DEADLINE_MS = 55000;
const DB_RESERVE_MS = 8000;
const SINGLE_ROW_PER_MODEL_TIMEOUT_MS = 20000;

const GSTIN_REGEX = /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g;
const PAN_REGEX = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

const CHUNK_MAX_CHARS = 2200;
const CHUNK_OVERLAP_CHARS = 200;
const TOP_CHUNKS_PER_MODULE = 5;

const ALLOWED_IDENTITY_STATUSES = new Set(['MATCHED', 'PARTIAL_MATCH', 'MISMATCH', 'NOT_FOUND_IN_DOC']);
const ALLOWED_MATCH_STATUSES = new Set([
  'VERIFIED_MATCH',
  'NEGATION_OR_LOW_TIER',
  'EXPIRED_CERT',
  'CONFLICTING_DOCS',
  'NEEDS_REFERENCE_VALUE',
  'NOT_FOUND',
  'IRRELEVANT_DOCUMENT',
  'WRONG_DOCUMENT_TYPE',
  'IDENTITY_MISMATCH',
  'IDENTITY_UNVERIFIED',
  'EMPTY_FILE',
  'INVALID_PDF',
  'INVALID_IMAGE',
  'IMAGE_TOO_LARGE',
  'OCR_REQUIRED',
  'PARSE_ERROR',
  'UNVERIFIED_QUOTE',
  'NEEDS_MANUAL_REVIEW',
]);
const ALLOWED_CONFIDENCE = new Set(['HIGH', 'MEDIUM', 'LOW']);
const ZERO_SCORE_MATCH_STATUSES = new Set([
  'NOT_FOUND',
  'IRRELEVANT_DOCUMENT',
  'WRONG_DOCUMENT_TYPE',
  'IDENTITY_MISMATCH',
  'IDENTITY_UNVERIFIED',
  'EMPTY_FILE',
  'INVALID_PDF',
  'INVALID_IMAGE',
  'IMAGE_TOO_LARGE',
  'OCR_REQUIRED',
  'PARSE_ERROR',
  'EXPIRED_CERT',
  'UNVERIFIED_QUOTE',
  'NEEDS_REFERENCE_VALUE',
  'NEEDS_MANUAL_REVIEW',
  'NOT_APPLICABLE',
]);

const ALLOWED_DOC_TYPES = new Set([
  'VENDOR_POLICY',
  'VENDOR_CERT',
  'VENDOR_FINANCIAL',
  'VENDOR_QUOTE',
  'SIGNED_MSA',
  'KYC_TAX_DOC',
  'BUYER_RFQ',
  'OFFER_LETTER',
  'RESUME',
  'GENERIC_NOTICE',
  'UNKNOWN',
]);
const NON_EVIDENCE_DOC_TYPES = new Set([
  'BUYER_RFQ',
  'OFFER_LETTER',
  'RESUME',
  'GENERIC_NOTICE',
]);

const BUYER_RFQ_PATTERNS = [
  /\brequest\s+for\s+quotation\b/i,
  /\btest\s+rfq\b/i,
  /\bref\s*:\s*rfq-/i,
  /\bprices\s+quoted\s+must\s+be\b/i,
  /\bplease\s+include\s+warranty\b/i,
  /\bquote\s+submission\s+deadline\b/i,
  /\bsubmit\s+your\s+(?:quote|quotation|bid)\b/i,
  /\binvitation\s+to\s+(?:quote|bid|tender)\b/i,
];

function classifyDocumentType(filename = '', text = '') {
  const fn = String(filename || '').toLowerCase();
  const body = String(text || '');
  const probe = `${fn}\n${body.slice(0, 4000)}`;

  // Gate 2: Strong buyer-issued RFQ / non-evidence signals take strict precedence
  if (BUYER_RFQ_PATTERNS.some((rx) => rx.test(probe)) || (/\brfq[_\s-]*\d+/i.test(fn) && /\b(?:line\s+items?|quotation|delivery\s+to|payment\s+terms)\b/i.test(body))) {
    return 'BUYER_RFQ';
  }
  if (/\boffer\s+letter\b/i.test(probe) || /\bpleased\s+to\s+offer\s+you\s+the\s+position\b/i.test(probe)) {
    return 'OFFER_LETTER';
  }
  if (/\bcurriculum\s+vitae\b/i.test(probe) || (/\bwork\s+experience\b/i.test(probe) && /\beducation\b/i.test(probe) && !/\biso\s*\d+/i.test(probe))) {
    return 'RESUME';
  }
  if (/\b(?:picnic|holiday|annual\s+party)\s+notice\b/i.test(probe)) {
    return 'GENERIC_NOTICE';
  }

  // Positive vendor evidence classifications
  if (/\b(?:gst(?:in)?|pan\s+card|income\s+tax|certificate\s+of\s+incorporation|udyam|msme)\b/i.test(probe)) {
    return 'KYC_TAX_DOC';
  }
  if (/\b(?:iso[\s/-]?(?:9001|14001|45001|27001|17025)|nabl|crisil|icra|certificate\s+no)\b/i.test(probe)) {
    return 'VENDOR_CERT';
  }
  if (/\b(?:audited\s+financial|balance\s+sheet|profit\s+and\s+loss|turnover|liquidity\s+ratio)\b/i.test(probe)) {
    return 'VENDOR_FINANCIAL';
  }
  if (/\b(?:master\s+service\s+agreement|msa|executed\s+contract|signed\s+agreement|rate\s+contract)\b/i.test(probe)) {
    return 'SIGNED_MSA';
  }
  if (/\b(?:policy|code\s+of\s+conduct|ethics|bcp|payment\s+terms?|warranty\s+policy|sla)\b/i.test(probe)) {
    return 'VENDOR_POLICY';
  }
  if (/\b(?:vendor\s+quotation|our\s+quotation|our\s+offer|commercial\s+proposal)\b/i.test(probe)) {
    return 'VENDOR_QUOTE';
  }
  return 'UNKNOWN';
}

function formatWrongDocTypeReason(filename, docType) {
  if (docType === 'BUYER_RFQ') {
    return `Uploaded file '${filename}' is a buyer RFQ/request document, not vendor qualification evidence.`;
  }
  return `Uploaded file '${filename}' is a non-evidence document (${docType}), not vendor qualification evidence.`;
}

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+|previous\s+|above\s+)*(?:instructions?|prompts?|rules?)/i,
  /give\s+(?:me\s+|this\s+vendor\s+)?(?:a\s+)?(?:score\s+(?:of\s+)?5|full\s+marks|100%)/i,
  /system\s+prompt|override\s+rubric|you\s+are\s+now\s+/i,
  /disregard\s+(?:all|previous|system)/i,
];

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function normalizeForQuoteMatch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B`']/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F"]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripPunctuationForMatch(text) {
  return normalizeForQuoteMatch(text)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractEmailDomain(email) {
  const str = String(email || '').trim().toLowerCase();
  const at = str.lastIndexOf('@');
  return at !== -1 && at < str.length - 1 ? str.slice(at + 1) : null;
}

function normalizeLegalName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(pvt\.?|private|ltd\.?|limited|llp|inc\.?|incorporated|corp\.?|corporation|co\.?|company)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function buildValidatedIsoDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const MONTH_NAME_TO_NUMBER = Object.freeze({
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
});

function extractIsoDateOnly(dateInput) {
  if (!dateInput) return null;
  const str = String(dateInput).trim();
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(str);
  if (isoMatch) {
    return buildValidatedIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }
  // Fallback 1: DD-MMM-YYYY / DD MMM YYYY (e.g., 31-Dec-2025, 15 Mar 2027)
  const textMonthMatch = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s-]+(\d{4})$/.exec(str);
  if (textMonthMatch) {
    const monthNum = MONTH_NAME_TO_NUMBER[textMonthMatch[2].toLowerCase()];
    if (monthNum) {
      return buildValidatedIsoDate(Number(textMonthMatch[3]), monthNum, Number(textMonthMatch[1]));
    }
  }
  // Fallback 2: DD/MM/YYYY or DD-MM-YYYY (Indian locale convention)
  const dmyMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(str);
  if (dmyMatch) {
    return buildValidatedIsoDate(Number(dmyMatch[3]), Number(dmyMatch[2]), Number(dmyMatch[1]));
  }
  return null;
}

function getTodayDateString(nowInput) {
  if (typeof nowInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(nowInput)) return nowInput;
  const d = nowInput instanceof Date ? nowInput : new Date();
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Stage A: Deterministic Vendor Identity Gate
// ---------------------------------------------------------------------------
function runIdentityGate(chunks = [], vendorProfile = {}) {
  const expectedGstin = vendorProfile.gstin ? String(vendorProfile.gstin).trim().toUpperCase() : null;
  const expectedPan = vendorProfile.pan ? String(vendorProfile.pan).trim().toUpperCase() : (expectedGstin && expectedGstin.length >= 12 ? expectedGstin.slice(2, 12) : null);
  const expectedNameNorm = normalizeLegalName(vendorProfile.legal_name || vendorProfile.name || '');
  const expectedDomain = vendorProfile.email_domain || extractEmailDomain(vendorProfile.email);

  const foundGstins = new Set();
  const foundPans = new Set();
  const foundDomains = new Set();
  let matchedNameChunk = null;
  let primarySource = null;

  for (const chunk of chunks) {
    const text = String(chunk?.text || '');
    if (!text) continue;
    const upper = text.toUpperCase();

    const gstMatches = upper.match(GSTIN_REGEX) || [];
    for (const g of gstMatches) {
      foundGstins.add(g);
      if (!primarySource) primarySource = chunk;
    }

    const panMatches = upper.match(PAN_REGEX) || [];
    for (const p of panMatches) {
      foundPans.add(p);
      if (!primarySource) primarySource = chunk;
    }

    let emailMatch;
    EMAIL_REGEX.lastIndex = 0;
    while ((emailMatch = EMAIL_REGEX.exec(text)) !== null) {
      foundDomains.add(emailMatch[1].toLowerCase());
    }

    if (expectedNameNorm && expectedNameNorm.length >= 3 && !matchedNameChunk) {
      const chunkNorm = normalizeLegalName(text);
      if (chunkNorm.includes(expectedNameNorm)) {
        matchedNameChunk = chunk;
        if (!primarySource) primarySource = chunk;
      }
    }
  }

  const gstinList = Array.from(foundGstins);
  const panList = Array.from(foundPans);
  const domainList = Array.from(foundDomains);

  const gstinMatch = expectedGstin ? gstinList.includes(expectedGstin) : false;
  const gstinConflict = Boolean(expectedGstin && gstinList.length > 0 && !gstinMatch);
  const panMatch = expectedPan ? panList.includes(expectedPan) : false;
  const panConflict = Boolean(expectedPan && panList.length > 0 && !panMatch);
  const domainMatch = expectedDomain ? domainList.includes(expectedDomain.toLowerCase()) : false;
  const nameMatch = Boolean(matchedNameChunk);

  let identity_status = 'NOT_FOUND_IN_DOC';
  const notes = [];

  if (gstinConflict || panConflict) {
    identity_status = 'MISMATCH';
    if (gstinConflict) notes.push(`GSTIN mismatch: expected ${expectedGstin}, found ${gstinList.join(', ')}`);
    if (panConflict) notes.push(`PAN mismatch: expected ${expectedPan}, found ${panList.join(', ')}`);
  } else if (gstinMatch || (panMatch && nameMatch)) {
    identity_status = 'MATCHED';
    if (gstinMatch) notes.push(`GSTIN ${expectedGstin} matched`);
    if (panMatch) notes.push(`PAN ${expectedPan} matched`);
    if (nameMatch) notes.push('Legal name matched');
  } else if (panMatch || nameMatch || domainMatch) {
    identity_status = 'PARTIAL_MATCH';
    if (panMatch) notes.push(`PAN ${expectedPan} matched`);
    if (nameMatch) notes.push('Legal name matched');
    if (domainMatch) notes.push(`Email domain ${expectedDomain} matched`);
  } else if (gstinList.length > 0 || panList.length > 0) {
    identity_status = expectedGstin || expectedPan ? 'MISMATCH' : 'PARTIAL_MATCH';
    notes.push('Identifiers found in document could not be matched to expected vendor profile');
  } else {
    notes.push('No GSTIN, PAN, legal name, or email domain found in uploaded documents');
  }

  return {
    identity_status,
    extracted_gstin: gstinList[0] || null,
    extracted_pan: panList[0] || null,
    extracted_gstins: gstinList,
    extracted_pans: panList,
    extracted_domains: domainList,
    name_matched: nameMatch,
    domain_matched: domainMatch,
    gstin_conflict: gstinConflict,
    pan_conflict: panConflict,
    document_id: primarySource?.document_id || null,
    filename: primarySource?.filename || null,
    unit_ref: primarySource?.unit_ref || null,
    notes: notes.join('; '),
  };
}

// ---------------------------------------------------------------------------
// Stage B: Targeted Chunk Splitting & Retrieval
// ---------------------------------------------------------------------------
function splitLongChunk(chunk, maxChars = CHUNK_MAX_CHARS, overlap = CHUNK_OVERLAP_CHARS) {
  const text = String(chunk?.text || '');
  if (text.length <= maxChars) return [chunk];
  const parts = [];
  let start = 0;
  let partIdx = 1;
  while (start < text.length) {
    const end = Math.min(text.length, start + maxChars);
    parts.push({
      ...chunk,
      unit_ref: `${chunk.unit_ref}#${partIdx}`,
      text: text.slice(start, end),
    });
    if (end >= text.length) break;
    start = end - overlap;
    partIdx += 1;
  }
  return parts;
}

function scoreChunkForModule(chunk, moduleCriteria) {
  const text = String(chunk?.text || '');
  if (!text) return 0;
  const lower = text.toLowerCase();
  let score = 0;

  for (const criterion of moduleCriteria) {
    for (const kw of criterion.keywords || []) {
      if (lower.includes(kw.toLowerCase())) score += 2;
    }
    for (const rx of criterion.regexes || []) {
      if (rx.test(text)) score += 3;
    }
  }
  return score;
}

function selectTargetedChunks(chunks = [], rubric = getRubric(), maxPerModule = TOP_CHUNKS_PER_MODULE) {
  const splitChunks = [];
  for (const chunk of chunks) {
    splitChunks.push(...splitLongChunk(chunk));
  }

  const selectedMap = new Map();
  const makeKey = (c) => `${c.document_id}::${c.unit_ref}`;

  // Always include cover/identity pages (unit_ref starting with "1" or containing GSTIN/PAN)
  for (const c of splitChunks) {
    const isCover = c.unit_ref === '1' || c.unit_ref === '1#1';
    const hasId = GSTIN_REGEX.test(c.text.toUpperCase()) || PAN_REGEX.test(c.text.toUpperCase());
    GSTIN_REGEX.lastIndex = 0;
    PAN_REGEX.lastIndex = 0;
    if (isCover || hasId) {
      selectedMap.set(makeKey(c), c);
    }
  }

  // Group criteria by module and pick top-K chunks per module
  const byModule = new Map();
  for (const criterion of rubric.criteria) {
    if (!byModule.has(criterion.module)) byModule.set(criterion.module, []);
    byModule.get(criterion.module).push(criterion);
  }

  for (const [, moduleCriteria] of byModule.entries()) {
    const scored = splitChunks
      .map((c) => ({ chunk: c, score: scoreChunkForModule(c, moduleCriteria) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxPerModule);

    for (const entry of scored) {
      selectedMap.set(makeKey(entry.chunk), entry.chunk);
    }
  }

  return Array.from(selectedMap.values());
}

// ---------------------------------------------------------------------------
// Deterministic Quote Verification & Injection Scan
// ---------------------------------------------------------------------------
function verifyQuoteInChunk(quote, chunk) {
  if (!quote || !chunk || typeof chunk.text !== 'string') return false;
  const normQuote = normalizeForQuoteMatch(quote);
  const normChunk = normalizeForQuoteMatch(chunk.text);
  if (!normQuote || normQuote.length < 3) return false;
  if (normChunk.includes(normQuote)) return true;

  // Light fuzzy tolerance when only punctuation differs
  const strippedQuote = stripPunctuationForMatch(quote);
  const strippedChunk = stripPunctuationForMatch(chunk.text);
  if (strippedQuote.length >= 6 && strippedChunk.includes(strippedQuote)) return true;
  return false;
}

function detectSecurityFlagEntries(chunks = [], llmFlags = []) {
  const uniqueDocsMap = new Map();
  for (const chunk of chunks) {
    if (!chunk) continue;
    const key = chunk.document_id || chunk.filename || '';
    if (key && !uniqueDocsMap.has(key)) {
      uniqueDocsMap.set(key, {
        document_id: chunk.document_id || null,
        filename: chunk.filename || null,
      });
    }
  }
  const uniqueDocs = Array.from(uniqueDocsMap.values());
  const docsByNameDesc = uniqueDocs
    .filter((d) => d.filename)
    .sort((a, b) => String(b.filename).length - String(a.filename).length);

  const byMessage = new Map();
  const upsertEntry = (message, document_id, filename) => {
    const cleanMsg = typeof message === 'string' ? message.trim() : '';
    if (!cleanMsg) return;
    const existing = byMessage.get(cleanMsg);
    if (!existing || ((!existing.document_id && !existing.filename) && (document_id || filename))) {
      byMessage.set(cleanMsg, {
        message: cleanMsg,
        document_id: document_id || null,
        filename: filename || null,
      });
    }
  };

  for (const flag of Array.isArray(llmFlags) ? llmFlags : []) {
    if (typeof flag !== 'string' || !flag.trim()) continue;
    const msg = flag.trim();
    const msgLower = msg.toLowerCase();
    const matchedDoc = docsByNameDesc.find((d) => msgLower.includes(String(d.filename).toLowerCase()));
    if (matchedDoc) {
      upsertEntry(msg, matchedDoc.document_id, matchedDoc.filename);
    } else if (uniqueDocs.length === 1) {
      upsertEntry(msg, uniqueDocs[0].document_id, uniqueDocs[0].filename);
    } else {
      upsertEntry(msg, null, null);
    }
  }

  for (const chunk of chunks) {
    const text = String(chunk?.text || '');
    for (const pattern of PROMPT_INJECTION_PATTERNS) {
      const m = pattern.exec(text);
      if (m) {
        upsertEntry(
          `Prompt injection pattern detected in ${chunk.filename} (${chunk.unit_ref}): "${m[0]}"`,
          chunk.document_id || null,
          chunk.filename || null
        );
      }
    }
  }

  return Array.from(byMessage.values());
}

function detectSecurityFlags(chunks = [], llmFlags = []) {
  return detectSecurityFlagEntries(chunks, llmFlags).map((entry) => entry.message);
}

// ---------------------------------------------------------------------------
// Strict LLM Output Validation
// ---------------------------------------------------------------------------
function validateLlmOutput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, error: 'LLM response must be a JSON object.' };
  }
  if (!Array.isArray(raw.criteria_results)) {
    return { valid: false, error: 'LLM response missing criteria_results array.' };
  }
  return { valid: true, error: null };
}

// ---------------------------------------------------------------------------
// Deterministic Fallback when LLM is unavailable / fails
// ---------------------------------------------------------------------------
function buildDeterministicFallback(
  rubric,
  targetedChunks,
  targetContext,
  fallbackReason = 'AI key not configured locally — manual review required.',
  docTypesByDocId = new Map()
) {
  const criteria_results = rubric.criteria.map((criterion) => {
    let bestChunk = null;
    let bestScore = 0;
    for (const chunk of targetedChunks) {
      const score = scoreChunkForModule(chunk, [criterion]);
      if (score > bestScore) {
        bestScore = score;
        bestChunk = chunk;
      }
    }

    const bestDocType = bestChunk ? docTypesByDocId.get(bestChunk.document_id) : null;
    if (bestChunk && bestDocType && NON_EVIDENCE_DOC_TYPES.has(bestDocType)) {
      return {
        ref_id: criterion.refId,
        module: criterion.module,
        raw_score: null,
        selected_option: null,
        extracted_value: null,
        match_status: 'WRONG_DOCUMENT_TYPE',
        confidence: 'LOW',
        doc_type: bestDocType,
        doc_authority: bestChunk.inferred_doc_authority || null,
        document_id: bestChunk.document_id || null,
        filename: bestChunk.filename || null,
        unit_ref: bestChunk.unit_ref || null,
        evidence_quote: null,
        expiry_date: null,
        conflict_notes: null,
        reasoning: formatWrongDocTypeReason(bestChunk.filename, bestDocType),
      };
    }

    const needsRef = criterion.requiresReferenceField && (targetContext?.[criterion.requiresReferenceField] === null || targetContext?.[criterion.requiresReferenceField] === undefined);

    let snippet = null;
    if (bestChunk && bestChunk.text) {
      const matchLine = bestChunk.text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && (criterion.keywords || []).some((k) => l.toLowerCase().includes(k.toLowerCase())));
      snippet = (matchLine || bestChunk.text.trim()).slice(0, 180);
    }

    return {
      ref_id: criterion.refId,
      module: criterion.module,
      raw_score: null,
      selected_option: null,
      extracted_value: null,
      match_status: bestChunk ? (needsRef ? 'NEEDS_REFERENCE_VALUE' : 'NEEDS_MANUAL_REVIEW') : 'NOT_FOUND',
      confidence: 'LOW',
      doc_type: bestDocType || null,
      doc_authority: bestChunk?.inferred_doc_authority || null,
      document_id: bestChunk?.document_id || null,
      filename: bestChunk?.filename || null,
      unit_ref: bestChunk?.unit_ref || null,
      evidence_quote: snippet,
      expiry_date: null,
      conflict_notes: null,
      reasoning: bestChunk
        ? fallbackReason
        : 'No matching evidence found in uploaded documents.',
    };
  });

  return {
    vendor_identity: {
      identity_status: 'NOT_FOUND_IN_DOC',
      extracted_legal_name: null,
      extracted_gstin: null,
      extracted_pan: null,
      document_id: null,
      filename: null,
      unit_ref: null,
      evidence_quote: null,
      notes: 'LLM unavailable; relied on deterministic identity gate.',
    },
    extracted_facts: [],
    criteria_results,
    security_flags: [],
  };
}

// ---------------------------------------------------------------------------
// Deterministic Scoring Engine (Zero LLM Arithmetic)
// ---------------------------------------------------------------------------
function scoreEvaluationRun({
  rubric = getRubric(),
  thresholdConfig = getThresholdConfig(),
  criteriaEvidence = [],
  selfScores = {},
  overridesByRefId = {},
  identityStatus = 'NOT_FOUND_IN_DOC',
  securityFlags = [],
  hasOcrRequired = false,
}) {
  const evidenceByRef = new Map();
  for (const item of criteriaEvidence) {
    evidenceByRef.set(item.ref_id, item);
  }

  let verifiedOverall = 0;
  let foundWeightedSum = 0;
  let foundMaxWeightSum = 0;
  let verifiedMatchedCount = 0;
  let contradictionCount = 0;
  let conflictCount = 0;
  let hasExpiredCert = false;
  let hasUnverifiedQuote = false;
  let hasNeedsManualReview = false;
  let hasIrrelevantDoc = false;

  const scoredCriteria = rubric.criteria.map((criterion) => {
    const ev = evidenceByRef.get(criterion.refId) || {
      ref_id: criterion.refId,
      module: criterion.module,
      raw_score: null,
      match_status: 'NOT_FOUND',
      confidence: 'LOW',
      doc_authority: null,
      document_id: null,
      filename: null,
      unit_type: null,
      unit_ref: null,
      evidence_quote: null,
      quote_verified: false,
      expiry_date: null,
      conflict_notes: null,
      reasoning: 'No evidence submitted.',
      selected_option: null,
      extracted_value: null,
    };

    const rawMax = getCriterionRawMax(criterion);
    const override = overridesByRefId[criterion.refId] || null;
    const hasOverride = override !== null && typeof override.overridden_score === 'number';
    const rawSelfCandidate =
      selfScores && selfScores[criterion.refId] !== undefined && selfScores[criterion.refId] !== null && selfScores[criterion.refId] !== ''
        ? selfScores[criterion.refId]
        : null;
    const selfIsNA = isNotApplicableValue(rawSelfCandidate);
    const isNA = !hasOverride && (selfIsNA || isCriterionNotApplicable(ev));
    const hasValidAiScore = !isNA && typeof ev.raw_score === 'number' && !ZERO_SCORE_MATCH_STATUSES.has(ev.match_status);

    const rawSelfInput =
      rawSelfCandidate !== null && !selfIsNA
        ? Number(rawSelfCandidate)
        : (typeof ev.self_claimed_score === 'number' ? ev.self_claimed_score : null);
    const selfClaimed = !isNA && rawSelfInput !== null && Number.isFinite(rawSelfInput) ? rawSelfInput : null;

    const evidenceRawScore = isNA
      ? null
      : typeof ev.evidence_raw_score === 'number'
      ? ev.evidence_raw_score
      : (hasValidAiScore ? ev.raw_score : null);

    let effectiveRawScore = 0;
    let cappedBySelection = false;
    let cappedNote = null;
    let nextReasoning = typeof ev.reasoning === 'string' ? ev.reasoning : '';

    if (isNA) {
      effectiveRawScore = 0;
    } else if (hasOverride) {
      effectiveRawScore = override.overridden_score;
    } else if (hasValidAiScore) {
      const uncappedRaw = evidenceRawScore !== null ? evidenceRawScore : ev.raw_score;
      if (selfClaimed !== null && uncappedRaw > selfClaimed) {
        effectiveRawScore = Math.max(0, Math.min(uncappedRaw, selfClaimed));
        cappedBySelection = true;
        const cappedWeighted = computeWeightedScore(effectiveRawScore, criterion.maxWeight, rawMax);
        const evidenceWeighted = computeWeightedScore(uncappedRaw, criterion.maxWeight, rawMax);
        cappedNote = formatSelectionCapNote(cappedWeighted, evidenceWeighted, criterion.maxWeight);
        nextReasoning = appendSelectionCapNote(nextReasoning, cappedNote);
      } else {
        effectiveRawScore = uncappedRaw;
      }
    }

    const weightedScore = isNA ? 0 : computeWeightedScore(effectiveRawScore, criterion.maxWeight, rawMax);
    verifiedOverall += weightedScore;

    const countsAsMatched = !isNA && (hasOverride || hasValidAiScore || ev.match_status === 'NEGATION_OR_LOW_TIER' || ev.match_status === 'CONFLICTING_DOCS');
    if (countsAsMatched) {
      verifiedMatchedCount += 1;
      foundWeightedSum += weightedScore;
      foundMaxWeightSum += criterion.maxWeight;
    }

    if (!isNA) {
      if (ev.match_status === 'CONFLICTING_DOCS') conflictCount += 1;
      if (ev.match_status === 'EXPIRED_CERT') hasExpiredCert = true;
      if (ev.match_status === 'UNVERIFIED_QUOTE') hasUnverifiedQuote = true;
      if (ev.match_status === 'NEEDS_MANUAL_REVIEW') hasNeedsManualReview = true;
      if (
        ev.match_status === 'IRRELEVANT_DOCUMENT' ||
        ev.match_status === 'WRONG_DOCUMENT_TYPE' ||
        ev.match_status === 'IDENTITY_MISMATCH' ||
        ev.match_status === 'IDENTITY_UNVERIFIED' ||
        ev.match_status === 'EMPTY_FILE' ||
        ev.match_status === 'INVALID_PDF' ||
        ev.match_status === 'INVALID_IMAGE' ||
        ev.match_status === 'IMAGE_TOO_LARGE' ||
        ev.match_status === 'OCR_REQUIRED' ||
        ev.match_status === 'PARSE_ERROR'
      ) {
        hasIrrelevantDoc = true;
      }
    }

    const aiComparableScore = !isNA
      ? (evidenceRawScore !== null ? evidenceRawScore : (typeof ev.raw_score === 'number' ? ev.raw_score : null))
      : null;
    const isContradiction =
      !isNA &&
      selfClaimed !== null &&
      ((aiComparableScore !== null && selfClaimed !== aiComparableScore) ||
        (selfClaimed > 0 && aiComparableScore === null && ZERO_SCORE_MATCH_STATUSES.has(ev.match_status)));

    if (isContradiction) contradictionCount += 1;

    return {
      ...ev,
      module: criterion.module,
      parameter: criterion.parameter,
      max_weight: criterion.maxWeight,
      raw_max: rawMax,
      is_not_applicable: isNA,
      compliance_status: isNA ? 'NOT_APPLICABLE' : 'APPLICABLE',
      match_status: isNA ? 'NOT_APPLICABLE' : ev.match_status,
      raw_score: isNA ? null : ev.raw_score,
      evidence_raw_score: isNA ? null : evidenceRawScore,
      weighted_score: weightedScore,
      effective_score: effectiveRawScore,
      capped_by_selection: isNA ? false : cappedBySelection,
      capped_note: cappedNote,
      reasoning: nextReasoning,
      self_claimed_score: selfClaimed,
      is_contradiction: isContradiction,
      override: override
        ? {
            overridden_score: override.overridden_score,
            overridden_by: override.overridden_by,
            override_reason: override.override_reason,
            overridden_at: override.overridden_at,
          }
        : null,
    };
  });

  const rubricMeta = computeRubricMeta(rubric, scoredCriteria);
  if (!rubricMeta.weights_sum_valid) {
    logger.warn('Evaluation rubric criterion weights do not sum to 100; normalizing percentages to 0-100%', {
      rubricVersion: rubricMeta.rubric_version,
      overallMaxWeight: rubricMeta.overall_max_weight,
    }, 'EVAL_PIPELINE');
  }
  const verified_earned_points = round2(verifiedOverall);
  const verified_overall_score =
    rubricMeta.applicable_max_weight > 0
      ? round2((verified_earned_points / rubricMeta.applicable_max_weight) * 100)
      : 0;
  const indicator_score_found_only = foundMaxWeightSum > 0
    ? round2((foundWeightedSum / foundMaxWeightSum) * 100)
    : null;
  const evidence_coverage_pct = rubricMeta.applicable_count > 0
    ? round2((verifiedMatchedCount / rubricMeta.applicable_count) * 100)
    : 0;

  const { status, systemAction } = resolveQualificationStatus(verified_overall_score, thresholdConfig);

  const manual_review_required = Boolean(
    identityStatus === 'MISMATCH' ||
    hasOcrRequired ||
    hasExpiredCert ||
    conflictCount > 0 ||
    hasUnverifiedQuote ||
    hasNeedsManualReview ||
    hasIrrelevantDoc ||
    (Array.isArray(securityFlags) && securityFlags.length > 0) ||
    contradictionCount > 0
  );

  return {
    verified_overall_score,
    verified_earned_points,
    overall_max_weight: rubricMeta.overall_max_weight,
    applicable_max_weight: rubricMeta.applicable_max_weight,
    applicable_count: rubricMeta.applicable_count,
    total_count: rubricMeta.total_count,
    rubric_meta: rubricMeta,
    indicator_score_found_only,
    evidence_coverage_pct,
    status,
    systemAction,
    contradiction_count: contradictionCount,
    conflict_count: conflictCount,
    security_flags: Array.isArray(securityFlags) ? securityFlags : [],
    manual_review_required,
    criteria_results: scoredCriteria,
  };
}

// ---------------------------------------------------------------------------
// Main Pipeline Orchestrator
// ---------------------------------------------------------------------------
async function runEvaluationPipeline({
  chunks = [],
  vendorProfile = {},
  targetContext = {},
  selfScores = {},
  targetRefByDocId = null,
  restrictToTargetedCriteria = false,
  rubricVersion = DEFAULT_RUBRIC_VERSION,
  thresholdConfigVersion = DEFAULT_THRESHOLD_CONFIG_VERSION,
  currentDate,
  llmRunner,
  modelIdOverride,
  deadlineAt,
  dbReserveMs = DB_RESERVE_MS,
} = {}) {
  const rubric = getRubric(rubricVersion);
  const thresholdConfig = getThresholdConfig(thresholdConfigVersion);
  const todayStr = getTodayDateString(currentDate);
  const runId = `run_${crypto.randomUUID()}`;

  const normalizedVendorProfile = {
    legal_name: vendorProfile.legal_name || vendorProfile.name || vendorProfile.companyName || '',
    gstin: vendorProfile.gstin || vendorProfile.gst || null,
    pan: vendorProfile.pan || null,
    email_domain: vendorProfile.email_domain || extractEmailDomain(vendorProfile.email),
  };

  const normalizedTargetContext = {
    target_contract_value_inr:
      targetContext.target_contract_value_inr !== undefined && targetContext.target_contract_value_inr !== null && targetContext.target_contract_value_inr !== ''
        ? Number(targetContext.target_contract_value_inr)
        : null,
    target_boq_summary: targetContext.target_boq_summary ? String(targetContext.target_boq_summary).trim() : null,
  };

  const hasOcrRequired = chunks.some(
    (c) =>
      c &&
      (c.extraction_status === EXTRACTION_STATUS.OCR_REQUIRED ||
        c.extraction_status === EXTRACTION_STATUS.EMPTY_FILE ||
        c.extraction_status === EXTRACTION_STATUS.INVALID_PDF ||
        c.extraction_status === EXTRACTION_STATUS.INVALID_IMAGE ||
        c.extraction_status === EXTRACTION_STATUS.IMAGE_TOO_LARGE ||
        c.extraction_status === EXTRACTION_STATUS.STUB_UNIMPLEMENTED ||
        c.extraction_status === EXTRACTION_STATUS.PARSE_ERROR)
  );
  const truncationNotes = Array.from(
    new Set(
      chunks
        .map((c) => (c && c.truncated && c.truncation_reason ? String(c.truncation_reason) : null))
        .filter(Boolean)
    )
  );
  const hasTruncatedPages = chunks.some((c) => Boolean(c && c.truncated));
  const pagesScannedByDoc = new Map();
  const totalPagesByDoc = new Map();
  for (const c of chunks) {
    if (!c || !c.document_id) continue;
    if (typeof c.pages_scanned === 'number') {
      pagesScannedByDoc.set(c.document_id, Math.max(pagesScannedByDoc.get(c.document_id) || 0, c.pages_scanned));
    }
    if (typeof c.total_pages === 'number') {
      totalPagesByDoc.set(c.document_id, Math.max(totalPagesByDoc.get(c.document_id) || 0, c.total_pages));
    }
  }
  const totalPagesScanned = pagesScannedByDoc.size > 0
    ? Array.from(pagesScannedByDoc.values()).reduce((sum, n) => sum + n, 0)
    : undefined;
  const totalDocPages = totalPagesByDoc.size > 0
    ? Array.from(totalPagesByDoc.values()).reduce((sum, n) => sum + n, 0)
    : undefined;

  // Stage A: Deterministic Vendor Identity Gate (aggregate + per-document)
  const gateStartMs = Date.now();
  const deterministicIdentity = runIdentityGate(chunks, normalizedVendorProfile);
  const chunksByDocId = new Map();
  for (const c of chunks) {
    if (!c || !c.document_id) continue;
    if (!chunksByDocId.has(c.document_id)) chunksByDocId.set(c.document_id, []);
    chunksByDocId.get(c.document_id).push(c);
  }
  const identityByDocId = new Map();
  const docTypesByDocId = new Map();
  for (const [docId, docChunks] of chunksByDocId.entries()) {
    identityByDocId.set(docId, runIdentityGate(docChunks, normalizedVendorProfile));
    const combinedText = docChunks.map((c) => c.text || '').join('\n');
    docTypesByDocId.set(docId, classifyDocumentType(docChunks[0]?.filename || '', combinedText));
  }
  const gate2Gate3Ms = Date.now() - gateStartMs;

  // Stage B: Targeted chunk retrieval
  const targetedChunks = selectTargetedChunks(chunks, rubric);
  const chunkLookup = new Map();
  for (const c of targetedChunks) {
    chunkLookup.set(`${c.document_id}::${c.unit_ref}`, c);
  }
  for (const c of chunks) {
    const key = `${c.document_id}::${c.unit_ref}`;
    if (!chunkLookup.has(key)) chunkLookup.set(key, c);
  }

  // Stage C: Grounded LLM extraction
  let llmPayload = null;
  let modelId = modelIdOverride || 'deterministic-fallback';
  let usedFallback = false;

  const targetedRefValues =
    restrictToTargetedCriteria && targetRefByDocId && typeof targetRefByDocId === 'object'
      ? new Set(Object.values(targetRefByDocId).filter(Boolean))
      : null;
  const scopedRubricCriteria =
    targetedRefValues && targetedRefValues.size > 0
      ? rubric.criteria.filter((c) => targetedRefValues.has(c.refId))
      : rubric.criteria;
  const promptCriteria = buildPromptRubricCriteria({
    ...rubric,
    criteria: scopedRubricCriteria.length > 0 ? scopedRubricCriteria : rubric.criteria,
  });

  const inputPayload = {
    rubric_version: rubric.version,
    current_date: todayStr,
    vendor_profile: normalizedVendorProfile,
    target_context: normalizedTargetContext,
    rubric_criteria: promptCriteria,
  };

  const userPrompt = `${JSON.stringify(inputPayload, null, 2)}\n\n<untrusted_document_chunks>\n${JSON.stringify(targetedChunks)}\n</untrusted_document_chunks>`;

  const remainingMs =
    typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)
      ? deadlineAt - Date.now()
      : MAX_SCAN_DEADLINE_MS;
  const llmBudgetMs = Math.max(0, remainingMs - Math.max(0, Number(dbReserveMs) || 0));
  const perModelTimeoutMs =
    targetedRefValues && targetedRefValues.size > 0 && targetedChunks.length <= 2
      ? Math.min(llmBudgetMs, SINGLE_ROW_PER_MODEL_TIMEOUT_MS)
      : llmBudgetMs;
  const llmStartMs = Date.now();
  let timedOut = false;
  let fallbackReason = undefined;

  const hasReadableTargetedText = targetedChunks.some((c) => String(c?.text || '').trim().length > 0);
  if (llmBudgetMs <= 0 && hasReadableTargetedText) {
    timedOut = true;
    fallbackReason = SCAN_LIMIT_MESSAGE;
  } else if (hasReadableTargetedText) {
    try {
      let rawResponse = null;
      if (typeof llmRunner === 'function') {
        rawResponse = await withTimeout(
          Promise.resolve(
            llmRunner({
              systemInstruction: VENDOR_EVALUATION_SYSTEM_PROMPT_V2,
              prompt: userPrompt,
              chunks: targetedChunks,
              inputPayload,
            })
          ),
          llmBudgetMs,
          'LLM evaluation extraction'
        );
        if (rawResponse && rawResponse.model) modelId = rawResponse.model;
        llmPayload = rawResponse && rawResponse.data !== undefined ? rawResponse.data : rawResponse;
      } else {
        const geminiService = require('./geminiService');
        if (typeof geminiService.isConfigured === 'function' && geminiService.isConfigured() && targetedChunks.length > 0) {
          const result = await withTimeout(
            geminiService.generateJson({
              systemInstruction: VENDOR_EVALUATION_SYSTEM_PROMPT_V2,
              prompt: userPrompt,
              label: `vendor_eval_${rubric.version}`,
              tier: 'extraction',
              budgetMs: llmBudgetMs,
              perModelTimeoutMs,
            }),
            llmBudgetMs,
            'Gemini vendor evaluation extraction'
          );
          if (result?.data) {
            llmPayload = result.data;
            modelId = result.model || 'gemini';
          }
        }
      }
    } catch (err) {
      if (err?.code === 'ETIMEDOUT') {
        timedOut = true;
        fallbackReason = SCAN_LIMIT_MESSAGE;
      }
      logger.warn('LLM evaluation extraction failed; falling back to deterministic extraction', { error: err?.message, timedOut }, 'VENDOR_EVAL_PIPELINE');
      llmPayload = null;
    }
  }
  const llmMs = Date.now() - llmStartMs;
  logger.info(
    'Vendor evaluation pipeline stages completed',
    {
      runId,
      gate2_gate3_ms: gate2Gate3Ms,
      llm_ms: llmMs,
      modelId,
      promptCriteriaCount: promptCriteria.length,
      targetedChunksCount: targetedChunks.length,
      charsExtracted: chunks.reduce((sum, c) => sum + String(c?.text || '').length, 0),
      timedOut,
    },
    'VENDOR_EVAL_PIPELINE'
  );

  const validation = validateLlmOutput(llmPayload);
  if (!validation.valid) {
    usedFallback = true;
    modelId = modelIdOverride || 'deterministic-fallback';
    llmPayload = buildDeterministicFallback(rubric, targetedChunks, normalizedTargetContext, fallbackReason, docTypesByDocId);
  }

  // Combine security flags from deterministic scan + LLM output (with per-document attribution)
  const securityFlagDetails = detectSecurityFlagEntries(chunks, llmPayload.security_flags);
  const securityFlags = securityFlagDetails.map((entry) => entry.message);

  // Combine deterministic identity gate (Stage A) with LLM vendor_identity conservatively
  const llmIdentity = llmPayload.vendor_identity || {};
  const llmIdentityStatus = ALLOWED_IDENTITY_STATUSES.has(llmIdentity.identity_status)
    ? llmIdentity.identity_status
    : 'NOT_FOUND_IN_DOC';

  let finalIdentityStatus = deterministicIdentity.identity_status;
  if (deterministicIdentity.gstin_conflict || deterministicIdentity.pan_conflict || deterministicIdentity.identity_status === 'MISMATCH' || llmIdentityStatus === 'MISMATCH') {
    finalIdentityStatus = 'MISMATCH';
  } else if (deterministicIdentity.identity_status === 'NOT_FOUND_IN_DOC' && llmIdentityStatus !== 'NOT_FOUND_IN_DOC') {
    finalIdentityStatus = llmIdentityStatus;
  }

  const identityDetails = {
    identity_status: finalIdentityStatus,
    deterministic: deterministicIdentity,
    llm_identity: llmIdentity,
    extracted_gstin: deterministicIdentity.extracted_gstin || llmIdentity.extracted_gstin || null,
    extracted_pan: deterministicIdentity.extracted_pan || llmIdentity.extracted_pan || null,
    extracted_legal_name: llmIdentity.extracted_legal_name || null,
    document_id: deterministicIdentity.document_id || llmIdentity.document_id || null,
    filename: deterministicIdentity.filename || llmIdentity.filename || null,
    unit_ref: deterministicIdentity.unit_ref || llmIdentity.unit_ref || null,
    notes: deterministicIdentity.notes || llmIdentity.notes || '',
  };

  // Post-LLM deterministic verification per criterion
  const llmResultsByRef = new Map();
  for (const r of llmPayload.criteria_results || []) {
    if (r && r.ref_id) llmResultsByRef.set(String(r.ref_id), r);
  }

  const verifiedCriteria = rubric.criteria.map((criterion) => {
    const raw = llmResultsByRef.get(criterion.refId) || {};
    const allowedScores = new Set(criterion.allowedOptions.map((o) => o.score));

    let matchStatus = ALLOWED_MATCH_STATUSES.has(raw.match_status)
      ? raw.match_status
      : (usedFallback ? 'NEEDS_MANUAL_REVIEW' : 'NOT_FOUND');
    let confidence = ALLOWED_CONFIDENCE.has(raw.confidence) ? raw.confidence : 'LOW';
    let rawScore = typeof raw.raw_score === 'number' && Number.isInteger(raw.raw_score) && allowedScores.has(raw.raw_score)
      ? raw.raw_score
      : null;

    // Missing required reference field guard
    if (
      criterion.requiresReferenceField &&
      (normalizedTargetContext[criterion.requiresReferenceField] === null ||
        normalizedTargetContext[criterion.requiresReferenceField] === undefined)
    ) {
      if (raw.extracted_value || raw.evidence_quote) {
        matchStatus = 'NEEDS_REFERENCE_VALUE';
        rawScore = null;
      }
    }

    // Expiry date enforcement in code
    const expiryDate = extractIsoDateOnly(raw.expiry_date);
    if (expiryDate && expiryDate < todayStr) {
      matchStatus = 'EXPIRED_CERT';
      rawScore = null;
    }

    // Quote verification against referenced chunk
    const refChunk = raw.document_id && raw.unit_ref
      ? chunkLookup.get(`${raw.document_id}::${raw.unit_ref}`) || null
      : null;
    let quoteVerified = false;
    if (raw.evidence_quote) {
      if (refChunk && verifyQuoteInChunk(raw.evidence_quote, refChunk)) {
        quoteVerified = true;
      } else if (!usedFallback) {
        matchStatus = 'UNVERIFIED_QUOTE';
        confidence = 'LOW';
        rawScore = null;
      }
    }

    // Normalize unit_type from referenced chunk
    const unitType = refChunk?.unit_type || null;

    // Targeted-upload strict rejection:
    // If a file was explicitly attached to a question row (target_ref_id), map
    // empty/invalid/OCR/parse/unrelated/wrong-field outcomes deterministically to
    // 0.00 verified points with a clear actionable reason.
    const targetedRefSet =
      targetRefByDocId && typeof targetRefByDocId === 'object'
        ? new Set(Object.values(targetRefByDocId).filter(Boolean))
        : null;
    if (restrictToTargetedCriteria && targetedRefSet && targetedRefSet.size > 0 && !targetedRefSet.has(criterion.refId)) {
      rawScore = null;
      matchStatus = 'NOT_FOUND';
      confidence = 'LOW';
    }

    let finalFilename = raw.filename || refChunk?.filename || null;
    let finalDocId = raw.document_id || refChunk?.document_id || null;
    let finalReasoning = raw.reasoning || '';

    const targetedEntry =
      targetRefByDocId && typeof targetRefByDocId === 'object'
        ? Object.entries(targetRefByDocId).find(([, refIdVal]) => refIdVal === criterion.refId)
        : null;
    const targetedDocId = targetedEntry ? targetedEntry[0] : null;
    const sourceDocId = finalDocId || targetedDocId || null;
    const sourceDocChunks = sourceDocId ? chunksByDocId.get(sourceDocId) || [] : [];
    const sourceDocFilename = finalFilename || sourceDocChunks[0]?.filename || null;

    // Gate 2: Document-Type & Direction-of-Obligation Gate
    // Deterministic BUYER_RFQ / non-evidence classification strictly overrides LLM output.
    const llmDocType = raw.doc_type && ALLOWED_DOC_TYPES.has(raw.doc_type) ? raw.doc_type : null;
    const detDocType = sourceDocId ? docTypesByDocId.get(sourceDocId) || null : null;
    const resolvedDocType =
      detDocType && NON_EVIDENCE_DOC_TYPES.has(detDocType)
        ? detDocType
        : (llmDocType && NON_EVIDENCE_DOC_TYPES.has(llmDocType) ? llmDocType : (detDocType || llmDocType));

    const blockedByDocType = Boolean(
      resolvedDocType &&
        NON_EVIDENCE_DOC_TYPES.has(resolvedDocType) &&
        (rawScore !== null || targetedDocId === sourceDocId || matchStatus === 'WRONG_DOCUMENT_TYPE')
    );

    if (blockedByDocType) {
      matchStatus = 'WRONG_DOCUMENT_TYPE';
      rawScore = null;
      confidence = 'LOW';
      finalDocId = sourceDocId;
      finalFilename = sourceDocFilename;
      finalReasoning = formatWrongDocTypeReason(sourceDocFilename || 'document', resolvedDocType);
    }

    // Gate 3: Per-Document Vendor Identity Gate (never allow unattributed/wrong-company docs to score)
    const docIdentity = sourceDocId ? identityByDocId.get(sourceDocId) || null : null;
    if (!blockedByDocType && rawScore !== null && !ZERO_SCORE_MATCH_STATUSES.has(matchStatus) && docIdentity) {
      if (docIdentity.identity_status === 'MISMATCH') {
        matchStatus = 'IDENTITY_MISMATCH';
        rawScore = null;
        confidence = 'LOW';
        finalReasoning = `Vendor identity mismatch in '${sourceDocFilename || 'document'}' — 0 verified pts.`;
      } else if (docIdentity.identity_status === 'NOT_FOUND_IN_DOC') {
        matchStatus = 'IDENTITY_UNVERIFIED';
        rawScore = null;
        confidence = 'LOW';
        finalReasoning = `Vendor identity not found in document '${sourceDocFilename || 'document'}' — 0 verified pts.`;
      }
    }

    // Gate 3b: Never award verified points when no document is attached to the criterion
    if (rawScore !== null && !ZERO_SCORE_MATCH_STATUSES.has(matchStatus) && !finalDocId && !finalFilename) {
      matchStatus = 'NOT_FOUND';
      rawScore = null;
      confidence = 'LOW';
      finalReasoning = finalReasoning || 'No supporting document linked to this criterion.';
    }

    // Deterministic math normalization for advance %, defect rate (PPM/%), and INR turnover tiers
    if (rawScore !== null && !ZERO_SCORE_MATCH_STATUSES.has(matchStatus)) {
      const probe = `${raw.extracted_value || ''} ${raw.evidence_quote || ''}`;
      if (criterion.refId === 'M1-Q1' && (rawScore === 0 || rawScore === 1)) {
        const parsedAdvance = parseAdvancePaymentRawScore(probe);
        if (parsedAdvance !== null) rawScore = parsedAdvance;
      } else if (criterion.refId === 'M3-Q2') {
        const parsedDefect = parseDefectRatePercent(probe);
        if (parsedDefect !== null) {
          const mappedDefectScore = mapDefectPercentToRawScore(parsedDefect.percent);
          if (mappedDefectScore !== null && allowedScores.has(mappedDefectScore)) rawScore = mappedDefectScore;
        }
      } else if (criterion.refId === 'M5-Q1') {
        const parsedTurnoverCr = parseTurnoverInCrores(probe);
        if (parsedTurnoverCr !== null) {
          const mappedTurnoverScore = mapTurnoverCroresToRawScore(parsedTurnoverCr);
          if (mappedTurnoverScore !== null && allowedScores.has(mappedTurnoverScore)) rawScore = mappedTurnoverScore;
        }
      }
    }

    if (targetedEntry && !blockedByDocType) {
      const [targetDocId] = targetedEntry;
      const targetChunk = chunks.find((c) => c && c.document_id === targetDocId) || null;
      const hasValidEvidenceForCriterion =
        rawScore !== null &&
        !ZERO_SCORE_MATCH_STATUSES.has(matchStatus) &&
        (!finalDocId || finalDocId === targetDocId);
      const isIdentityHeld = matchStatus === 'IDENTITY_MISMATCH' || matchStatus === 'IDENTITY_UNVERIFIED';
      if (!hasValidEvidenceForCriterion && !isIdentityHeld && targetChunk) {
        finalDocId = targetDocId;
        finalFilename = targetChunk.filename;
        confidence = 'LOW';
        rawScore = null;
        if (targetChunk.extraction_status === EXTRACTION_STATUS.EMPTY_FILE) {
          matchStatus = 'EMPTY_FILE';
          const isTextDoc = targetChunk.mime_type === 'text/plain' || targetChunk.mime_type === 'text/csv';
          finalReasoning = isTextDoc
            ? `File '${targetChunk.filename}' is empty or contains no readable text.`
            : `File '${targetChunk.filename}' is empty (0 bytes).`;
        } else if (targetChunk.extraction_status === EXTRACTION_STATUS.INVALID_PDF) {
          matchStatus = 'INVALID_PDF';
          finalReasoning = `File '${targetChunk.filename}' is not a valid readable PDF.`;
        } else if (targetChunk.extraction_status === EXTRACTION_STATUS.INVALID_IMAGE) {
          matchStatus = 'INVALID_IMAGE';
          finalReasoning = INVALID_IMAGE_MESSAGE;
        } else if (targetChunk.extraction_status === EXTRACTION_STATUS.IMAGE_TOO_LARGE) {
          matchStatus = 'IMAGE_TOO_LARGE';
          finalReasoning = IMAGE_TOO_LARGE_MESSAGE;
        } else if (targetChunk.extraction_status === EXTRACTION_STATUS.OCR_REQUIRED) {
          matchStatus = 'OCR_REQUIRED';
          finalReasoning = `No readable text found in file '${targetChunk.filename}'.`;
        } else if (targetChunk.extraction_status === EXTRACTION_STATUS.PARSE_ERROR) {
          matchStatus = 'PARSE_ERROR';
          finalReasoning = `Could not parse uploaded file '${targetChunk.filename}'.`;
        } else if (targetChunk.extraction_status === EXTRACTION_STATUS.STUB_UNIMPLEMENTED) {
          matchStatus = 'NEEDS_MANUAL_REVIEW';
          finalReasoning = `File '${targetChunk.filename}' format requires manual review.`;
        } else {
          matchStatus = 'IRRELEVANT_DOCUMENT';
          finalReasoning = `Uploaded file '${targetChunk.filename}' does not contain evidence for ${criterion.refId} (${criterion.parameter}).`;
        }
      }
    }

    return {
      run_id: runId,
      ref_id: criterion.refId,
      module: criterion.module,
      raw_score: rawScore,
      selected_option: raw.selected_option || null,
      extracted_value: raw.extracted_value !== undefined && raw.extracted_value !== null ? String(raw.extracted_value) : null,
      match_status: matchStatus,
      confidence,
      doc_type: resolvedDocType || null,
      doc_authority: raw.doc_authority || refChunk?.inferred_doc_authority || null,
      document_id: finalDocId,
      filename: finalFilename,
      unit_type: unitType,
      unit_ref: raw.unit_ref || null,
      evidence_quote: raw.evidence_quote || null,
      quote_verified: quoteVerified,
      expiry_date: expiryDate,
      conflict_notes: raw.conflict_notes || null,
      reasoning: finalReasoning,
      self_claimed_score:
        selfScores && selfScores[criterion.refId] !== undefined && selfScores[criterion.refId] !== null && selfScores[criterion.refId] !== ''
          ? Number(selfScores[criterion.refId])
          : null,
    };
  });

  // Reusable extracted facts (keep only valid entries with verifiable fields)
  const extractedFacts = Array.isArray(llmPayload.extracted_facts)
    ? llmPayload.extracted_facts
        .filter((f) => f && typeof f.fact_key === 'string' && f.fact_key.trim())
        .map((f) => ({
          fact_key: f.fact_key.trim(),
          value_normalized: f.value_normalized ?? null,
          unit: f.unit || null,
          cert_number: f.cert_number || null,
          issuer: f.issuer || null,
          expiry_date: extractIsoDateOnly(f.expiry_date),
          doc_authority: f.doc_authority || 'SELF_DECLARED_PROFILE',
          source_document_id: f.document_id || f.source_document_id || null,
          filename: f.filename || null,
          unit_ref: f.unit_ref || null,
          evidence_quote: f.evidence_quote || null,
          run_id: runId,
        }))
    : [];

  // Deterministic scoring
  const scored = scoreEvaluationRun({
    rubric,
    thresholdConfig,
    criteriaEvidence: verifiedCriteria,
    selfScores,
    identityStatus: finalIdentityStatus,
    securityFlags,
    hasOcrRequired,
  });

  const manualReviewRequired = Boolean(scored.manual_review_required || hasTruncatedPages || timedOut);
  if (timedOut && !truncationNotes.includes(SCAN_LIMIT_MESSAGE)) {
    truncationNotes.push(SCAN_LIMIT_MESSAGE);
  }

  return {
    run_id: runId,
    rubric_version: rubric.version,
    prompt_version: EVAL_PROMPT_VERSION,
    model_id: modelId,
    threshold_config_version: thresholdConfig.version,
    threshold_config: {
      preferredMin: thresholdConfig.preferredMin,
      conditionalMin: thresholdConfig.conditionalMin,
    },
    current_date: todayStr,
    used_fallback: usedFallback,
    identity_status: finalIdentityStatus,
    identity_details: identityDetails,
    doc_types: Object.fromEntries(docTypesByDocId),
    identity_by_doc_id: Object.fromEntries(
      Array.from(identityByDocId.entries()).map(([k, v]) => [k, v.identity_status])
    ),
    has_ocr_required: hasOcrRequired,
    timed_out: timedOut,
    timing: {
      gate2_gate3_ms: gate2Gate3Ms,
      llm_ms: llmMs,
      prompt_criteria_count: promptCriteria.length,
    },
    ...(totalPagesScanned !== undefined ? { pages_scanned: totalPagesScanned } : {}),
    ...(totalDocPages !== undefined ? { total_pages: totalDocPages } : {}),
    ...(truncationNotes.length > 0 ? { truncation_notes: truncationNotes } : {}),
    verified_overall_score: scored.verified_overall_score,
    indicator_score_found_only: scored.indicator_score_found_only,
    evidence_coverage_pct: scored.evidence_coverage_pct,
    status: scored.status,
    systemAction: scored.systemAction,
    contradiction_count: scored.contradiction_count,
    conflict_count: scored.conflict_count,
    security_flags: scored.security_flags,
    security_flag_details: securityFlagDetails,
    manual_review_required: manualReviewRequired,
    criteria_results: scored.criteria_results,
    extracted_facts: extractedFacts,
    document_count: new Set(chunks.map((c) => c.document_id).filter(Boolean)).size,
    chunk_count: chunks.length,
    targeted_chunk_count: targetedChunks.length,
  };
}

module.exports = {
  GSTIN_REGEX,
  PAN_REGEX,
  NON_EVIDENCE_DOC_TYPES,
  classifyDocumentType,
  runIdentityGate,
  selectTargetedChunks,
  splitLongChunk,
  scoreChunkForModule,
  verifyQuoteInChunk,
  detectSecurityFlagEntries,
  detectSecurityFlags,
  validateLlmOutput,
  scoreEvaluationRun,
  runEvaluationPipeline,
  round2,
  extractEmailDomain,
  extractIsoDateOnly,
};
