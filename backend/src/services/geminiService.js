/**
 * Gemini AI Document Extraction Service
 *
 * Extracts RFQ line items from an uploaded document. This is the Node equivalent
 * of AIExtractionService + GeminiApiClient in the Java p2pservices app, and it
 * keeps that service's two most important guarantees:
 *
 *   - Accuracy over completeness. The model is told never to guess a quantity,
 *     never to default it to 1, and never to reuse a number from the
 *     specification as the purchase quantity. A missing value comes back null so
 *     the buyer is asked, rather than being handed a fabricated figure.
 *   - Strict JSON. The response is parsed, not interpreted; anything that is not
 *     valid JSON with an `items` array is treated as a failed extraction.
 *
 * The API key is read from the environment on the server only. Callers receive a
 * documented failure reason instead of an exception, so the wizard can fall back
 * to manual line-item entry.
 */

const {
  GEMINI_CONFIG,
  SPREADSHEET_EXTRACTION_CONFIG,
  GEMINI_INLINE_MIME_TYPES,
  DEFAULT_CURRENCY,
  SUPPORTED_CURRENCY_MAP,
  normalizeCurrencyCode,
} = require('../config/constants');
const { sanitizeTextForModel } = require('./documentTextSanitizer');
const quoteDocumentExtractor = require('./quoteDocumentExtractor');
const {
  buildUniqueNameIndex,
  buildUnquotedLineItem,
  computeQuotedLineMath,
  isNaToken,
  matchCanonicalRfqItem,
  parseOptionalPercentToken,
  parseUnitPriceToken,
} = require('./partialQuoteHelper');
const { logger } = require('./loggerService');
const {
  normalizeUnit,
  extractUnitFromHeader,
  extractUnitFromText,
  parseValidQuantity,
} = require('./unitNormalization');
const spreadsheetExtractionService = require('./spreadsheetExtractionService');
const pdfBatchService = require('./pdfBatchService');
const {
  parseSpreadsheetDate,
  matchHeaderField,
  isNonItemSummaryRow,
  extractSpreadsheetLineItems,
} = spreadsheetExtractionService;
const {
  normalizeAmount,
  ensureTaxonomyLoaded,
  taxonomyCategoryNames,
  canonicalMajor,
  taxonomyPairForMinor,
  matchByKeyword,
  isGenericCategory,
  defaultMinorForMajor,
  isMinorUnderMajor,
} = require('./rfqIngestionService');

/** Machine-readable outcomes the route maps onto responses. */
const EXTRACTION_STATUS = {
  SUCCESS: 'SUCCESS',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  NO_CONTENT: 'NO_CONTENT',
  DOCUMENT_TOO_LARGE: 'DOCUMENT_TOO_LARGE',
  UNSUPPORTED_TYPE: 'UNSUPPORTED_TYPE',
  AI_FAILED: 'AI_FAILED',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  NO_ITEMS_FOUND: 'NO_ITEMS_FOUND',
};

/**
 * Instruction block sent with every request.
 *
 * Condensed from prompts/rfq_prompt.txt in the Java service. The prohibitions are
 * load-bearing: without them the model routinely lifted a dimension out of the
 * specification and returned it as the order quantity.
 */
const VALID_LINE_ITEM_RULES_STRICT = `- VALID LINE ITEM RULES: Only extract items that have an explicit product description and a valid stated positive purchase quantity (> 0).
- If a row in the document lacks a quantity, or has a zero, negative, or invalid quantity, do NOT extract it and do NOT default the quantity to 1.`;

const VALID_LINE_ITEM_RULES_EMAIL = `- VALID LINE ITEM RULES: Extract EVERY procurement line item that has an explicit product description, even if quantity, unit of measure (UOM), or specification is missing.
- If a line item in the email lacks a quantity, still extract the item and set quantity to null (DO NOT skip the item and DO NOT default the quantity to 1).`;

const EXTRACTION_PROMPT = `You are an enterprise RFQ extraction engine. Extract ONLY procurement line items that are explicitly present in the supplied document.

ACCURACY IS MORE IMPORTANT THAN COMPLETENESS. DO NOT GUESS.
- DO NOT infer a purchase quantity from a specification, dimension or model number.
- DO NOT default a missing quantity to 1. Return null instead.
- DO NOT invent items, units, dates or specifications that are not stated.
- A spreadsheet may be flattened with cells separated by " | ", one row per line. A label may sit in one cell with its value in the next cell on the same line, or as a column header with values in the rows beneath it. Read both layouts.
- If the document is an image or a scan, read the table structure, paragraphs, or bulleted list and match each quantity to the item it sits on.
- If multiple attachments/images are supplied (such as inline email body images):
  - Any screenshot of requirements (table, paragraphs, or bulleted format) MUST be parsed as procurement line items, and its filename MUST be included in "requirementImageNames".
  - Any pure image with labeling (e.g. product photo, labeled part diagram, schematic) or image that cannot be read as a requirement list MUST NOT have line items invented from it and MUST NOT be listed in "requirementImageNames" (so it goes straight to Supporting Documents).

CRITICAL QUANTITY AND UNIT EXTRACTION:
- Extract both the purchase quantity and the unit of measure (e.g. "Nos", "Mtr", "Set", "Kg", "Units", "Pcs", "Boxes", "Bags") for every line item.
- If quantity and unit are written together (e.g. "10 Nos", "500 Mtr", "25 Sets", "100 Pcs", "50 Kg"), separate them: put the numeric count in "quantity" and the unit in "unit".
- If the unit is in the column header (e.g. "Qty (Nos)", "Quantity in Mtrs") or in the item description (e.g. "Gate Valve 2 inch - 10 Nos"), extract the unit into "unit".
- If no unit is stated anywhere for a countable item with quantity (e.g. "20 Business Laptops", "5 Motors"), default to "Nos". Only return null/empty if no quantity or count exists.

EXHAUSTIVE EXTRACTION ACROSS ALL WORKSHEETS (NO ARBITRARY LIMITS):
- Extract ALL valid procurement line items across all worksheets (indicated by "SHEET: <sheetName>") and all sections in the document.
- Do NOT limit extraction to 10 items or provide an arbitrary sample. If the document contains 50, 100, 200, or more items, extract every single valid item.
${VALID_LINE_ITEM_RULES_STRICT}

DESCRIPTION vs SPECIFICATION
- When a document prices items with a separate specification column, use it as stated.
- When one description carries both the item and its technical detail, split it. Keep the product name plus any size, dimension, bore, length or model token that IDENTIFIES the item in "itemDescription", and move the qualifying detail — material grade, standard, class, rating, voltage, phase, efficiency, certification, finish — into "specification".
- Splitting only moves text that is already written in the document. Never add a specification that is not stated, and never drop a token: every word of the original description must appear in one field or the other.
- Example: "Industrial Ball Valve, 2 inch, SS316, Class 150, threaded" becomes itemDescription "Industrial Ball Valve 2 inch" and specification "SS316, Class 150, threaded", because the bore identifies the valve while the material and class qualify it.

MONETARY VALUES
- Report money as a plain number with no currency symbol, thousands separator or words. "Rs. 1,45,000/-" becomes 145000.
- DO NOT calculate, estimate or infer a price that is not printed in the document. Omit unstated prices entirely; never invent or calculate them.
- "estimatedBudget" is only for a stated overall value such as a grand total, total amount, estimated value or budget ceiling. If the document only prices individual lines, omit "estimatedBudget".
- NEVER extract footer, summary, tax, commercial, or heading rows (e.g. "TOTAL AMOUNT (EXCLUDING GST)", "Grand Total", "Sub-Total", "CGST/SGST/IGST", "Freight Charges", "Discount", "Round Off", "Amount in words", "Terms & Conditions", or bare section headings with no quantity/unit) as line items in "items".
- For tabular spreadsheets: treat serial/index columns (e.g. "NOS", "S.No", "Sr.No", "1.01", "2.03") as row numbers, NOT quantities. When a sheet has both a short "ITEM" column and a "Description" (or misspelled "Discription") column, keep the short name in "itemDescription" and put the full technical paragraph in "specification". Preserve any "MAKE"/"Brand" value in "brand" and/or "specification". For dependent sub-rows starting with "(" or "Same as above", inherit the parent item name and put the detail in "specification". Ignore lines marked "[CONTEXT ONLY - DO NOT RE-EXTRACT PREVIOUS ITEM]".

OUTPUT JSON SPECIFICATION:
Return a SINGLE JSON object with this shape and no surrounding prose or markdown:
{
  "documentTitle": "Optional string, short title for overall requirement if stated",
  "category": "String, MANDATORY: Choose the single best-fitting category copied exactly from the CATEGORY LIST. MUST NEVER be null.",
  "majorCategory": "String, MANDATORY: Choose the single best-fitting major category copied exactly from the Major categories in the CATEGORY LIST. MUST NEVER be null.",
  "minorCategory": "String, MANDATORY: Choose the single best-fitting minor category copied exactly from the Minor categories in the CATEGORY LIST that belongs to the majorCategory. MUST NEVER be null or empty.",
  "deliveryDate": "Optional string in YYYY-MM-DD for the BUYER's target or required delivery date (never a vendor's quoted delivery date)",
  "deliveryLocation": "Optional destination string if stated",
  "deliveryCity": "Optional destination city if stated",
  "deliveryState": "Optional destination state if stated",
  "deliveryPincode": "Optional postal code if stated",
  "estimatedBudget": 500000,
  "currency": "Optional 3-letter ISO currency code if explicitly stated (one of INR, USD, EUR, GBP, AED). Default INR.",
  "paymentTerms": "Optional string for overall RFQ payment terms (e.g. Net 30, 50% advance, LC, credit days) if stated, else null.",
  "termsAndConditions": "Optional string for overall RFQ commercial terms (warranty, freight, packing/forwarding, GST notes, inspection, LD/penalty clauses) if stated, else null.",
  "remarks": "Optional string for overall RFQ-level buyer remarks, special instructions, or delivery/dispatch notes if stated, else null.",
  "otherInformation": ["Optional array of short strings for any other RFQ-level commercial or compliance notes that apply to the whole RFQ rather than one item. Omit or null if none."],
  "requirementImageNames": ["Optional array of image filenames from which requirement line items were extracted"],
  "items": [
    ["itemDescription", quantity, "unit", "specification", unitPrice, totalPrice, "minorCategory"]
  ]
}

RFQ-LEVEL COMMERCIAL & REMARKS SEPARATION (STRICT)
- Extract paymentTerms, termsAndConditions, remarks, and otherInformation from BOTH the email body AND any attached PDF/Excel/Word/text files. Keep null when absent — NEVER fabricate.
- Keep purely technical product specs in item "specification" ("s"). Do NOT bleed payment terms, T&C, or general RFQ notes into line-item "specification".
- Put item-specific remarks/conditions (e.g. "urgent", "only make X", "partial lot ok", "sample required") into item "remarks" ("rm"); keep null when absent.
- Do NOT repeat an overall RFQ-level remark on every single line item.

CRITICAL COMPACT ROW ARRAY SPECIFICATION (MANDATORY FOR SPEED & COMPLETE RECALL):
- Each item in "items" MUST be a compact JSON array of values (NOT a verbose object with repeated null keys):
  ["itemDescription", quantity, "unit", "specification", unitPrice, totalPrice, "minorCategory"]
- Field positions in each item array:
  1. itemDescription (String, REQUIRED): Product or material name including size, dimension, bore or model token.
  2. quantity (Number or null): Stated purchase quantity as a plain number. Never guess or default to 1. Return null if unstated.
  3. unit (String or null): Unit of measure (e.g. "Nos", "Mtr", "Set", "Kg", "Units") if stated.
  4. specification (String or null): Technical specifications, material grade, standard, rating or details if stated.
  5. unitPrice (Number or null): Stated unit price as a plain number if stated.
  6. totalPrice (Number or null): Stated line total price as a plain number if stated.
  7. minorCategory (String, MANDATORY): Choose the single best-fitting minor category for this line item copied exactly from the Minor categories in the CATEGORY LIST.
- Optional trailing elements if stated in document: [..., brand, targetDate, deliveryLocation].
- Trailing nulls at the end of the item array may be omitted to save tokens (e.g. ["Hex bolt M8x250", 25, "PCS"]).
- Extract EVERY SINGLE valid line item from page 1 through the very last page without stopping early or summarizing.

If the document contains no procurement line items at all, return {"items": []}.`;

/**
 * Strict Gemini OpenAPI responseSchema using compact short keys (`d`, `q`, `u`, `s`, `up`, `tp`, `mc`, `b`, `dt`, `loc`).
 * Combines 100% constrained-decoding column alignment with ~50% fewer output tokens on 100-500 item PDFs.
 */
const EXTRACTION_RESPONSE_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    documentTitle: { type: 'STRING', nullable: true },
    category: { type: 'STRING', nullable: true },
    majorCategory: { type: 'STRING', nullable: true },
    minorCategory: { type: 'STRING', nullable: true },
    deliveryDate: { type: 'STRING', nullable: true },
    deliveryLocation: { type: 'STRING', nullable: true },
    deliveryCity: { type: 'STRING', nullable: true },
    deliveryState: { type: 'STRING', nullable: true },
    deliveryPincode: { type: 'STRING', nullable: true },
    estimatedBudget: { type: 'NUMBER', nullable: true },
    currency: { type: 'STRING', nullable: true },
    paymentTerms: { type: 'STRING', nullable: true },
    termsAndConditions: { type: 'STRING', nullable: true },
    remarks: { type: 'STRING', nullable: true },
    otherInformation: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      nullable: true,
    },
    requirementImageNames: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      nullable: true,
    },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          d: { type: 'STRING', description: 'Item description / product name' },
          q: { type: 'NUMBER', nullable: true, description: 'Stated positive purchase quantity' },
          u: { type: 'STRING', nullable: true, description: 'Unit of measure' },
          s: { type: 'STRING', nullable: true, description: 'Technical specifications' },
          up: { type: 'NUMBER', nullable: true, description: 'Unit price' },
          tp: { type: 'NUMBER', nullable: true, description: 'Line total price' },
          mc: { type: 'STRING', nullable: true, description: 'Minor category from CATEGORY LIST' },
          b: { type: 'STRING', nullable: true, description: 'Brand / make' },
          dt: { type: 'STRING', nullable: true, description: 'Target delivery date YYYY-MM-DD' },
          loc: { type: 'STRING', nullable: true, description: 'Delivery location' },
          rm: { type: 'STRING', nullable: true, description: 'Item-specific remark or condition (not overall RFQ remarks or technical specs)' },
        },
        required: ['d'],
      },
    },
  },
  required: ['items'],
});

/** True when a real extraction call can be attempted. */
function isConfigured() {
  return resolveApiKeys().length > 0;
}

/**
 * Safely masks an API key for structured debugging logs without leaking credentials.
 * Example: 'AQ.Ab8RN6LUTaZniq7...' -> 'AQ.Ab8...JGQ'
 */
function maskApiKey(key) {
  if (!key || typeof key !== 'string') return 'none';
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '***';
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

/** Resolve API keys pool from GEMINI_CONFIG.API_KEYS, GEMINI_CONFIG.API_KEY, numbered env vars, and GEMINI_CONFIG.BACKUP_KEYS. */
function resolveApiKeys() {
  const keys = [];
  // Rejects only the template text an unfilled env value carries. No real key is named in code.
  const isInvalidPlaceholder = (k) => typeof k === 'string' && k === 'placeholder';
  const addKey = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      val.forEach(addKey);
      return;
    }
    String(val).split(',').map((k) => k.trim()).filter((k) => k && !isInvalidPlaceholder(k)).forEach((k) => keys.push(k));
  };

  const poolKeys = (GEMINI_CONFIG.API_KEYS !== undefined && GEMINI_CONFIG.API_KEYS !== '' && (!Array.isArray(GEMINI_CONFIG.API_KEYS) || GEMINI_CONFIG.API_KEYS.length > 0))
    ? GEMINI_CONFIG.API_KEYS
    : (typeof process !== 'undefined' && process.env && process.env.GEMINI_API_KEYS) ||
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.GEMINI_API_KEYS);
  addKey(poolKeys);

  for (let i = 1; i <= 20; i++) {
    const numberedKey = typeof process !== 'undefined' && process.env ? process.env[`GEMINI_API_KEY_${i}`] : undefined;
    if (numberedKey) {
      addKey(numberedKey);
    }
  }

  const primaryKey = GEMINI_CONFIG.API_KEY !== undefined
    ? GEMINI_CONFIG.API_KEY
    : (typeof process !== 'undefined' && process.env && process.env.GEMINI_API_KEY) ||
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.GEMINI_API_KEY);
  addKey(primaryKey);

  const backupKeys = GEMINI_CONFIG.BACKUP_KEYS !== undefined
    ? GEMINI_CONFIG.BACKUP_KEYS
    : (typeof process !== 'undefined' && process.env && process.env.GEMINI_BACKUP_KEYS) ||
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.GEMINI_BACKUP_KEYS);

  if (keys.length > 0) {
    addKey(backupKeys);
  }

  return Array.from(new Set(keys));
}

/**
 * Models to attempt in order, deduplicated.
 * - `tier === 'email'`: accuracy-first chain for background email RFQ & vendor quote extraction (`GEMINI_EMAIL_MODELS`).
 * - `tier === 'fast'`: lightweight chain for UI metadata/schema-mapping/classification (`GEMINI_FAST_MODELS`).
 * - `tier === 'ui'` / `'extraction'` (default): lowest-latency UI chain (`GEMINI_UI_MODELS` / `GEMINI_MODELS`).
 */
function resolveModelChain(tier = 'extraction') {
  if (tier === 'email' && Array.isArray(GEMINI_CONFIG.EMAIL_MODELS) && GEMINI_CONFIG.EMAIL_MODELS.length > 0) {
    return Array.from(new Set(GEMINI_CONFIG.EMAIL_MODELS.filter(Boolean)));
  }
  if (tier === 'fast' && Array.isArray(GEMINI_CONFIG.FAST_MODELS) && GEMINI_CONFIG.FAST_MODELS.length > 0) {
    return Array.from(new Set(GEMINI_CONFIG.FAST_MODELS.filter(Boolean)));
  }
  const models = Array.isArray(GEMINI_CONFIG.MODELS) && GEMINI_CONFIG.MODELS.length > 0
    ? GEMINI_CONFIG.MODELS
    : [GEMINI_CONFIG.PRIMARY_MODEL, ...(GEMINI_CONFIG.FALLBACK_MODELS || [])].filter(Boolean);
  return Array.from(new Set(models.filter(Boolean)));
}

/**
 * Resolve model-appropriate thinkingConfig for Gemini REST requests.
 * - Background email extraction (`tier === 'email'`): uses highest thinking (`HIGH` for
 *   Gemini 3.x/4.x, dynamic max `-1` for Gemini 2.5) for maximum accuracy.
 * - UI / fast extraction: uses lowest supported latency (`MINIMAL` for `-lite`, `LOW` for
 *   full Gemini 3.x/4.x, `0` for Gemini 2.5).
 */
function resolveThinkingConfig(model, tier = 'extraction') {
  const name = String(model || '').toLowerCase();
  const isModernFamily = name.startsWith('gemini-3') || name.startsWith('gemini-4');
  if (tier === 'email') {
    if (isModernFamily) {
      return { thinkingLevel: GEMINI_CONFIG.EMAIL_THINKING_LEVEL || 'HIGH' };
    }
    if (name.startsWith('gemini-2.5')) {
      return { thinkingBudget: -1 };
    }
    return null;
  }
  if (isModernFamily && name.includes('-lite')) {
    return { thinkingLevel: GEMINI_CONFIG.THINKING_LEVEL || 'MINIMAL' };
  }
  if (isModernFamily) {
    return { thinkingLevel: GEMINI_CONFIG.FLASH_THINKING_LEVEL || 'LOW' };
  }
  if (name.startsWith('gemini-2.5')) {
    return { thinkingBudget: 0 };
  }
  return null;
}

/**
 * Pull the model's text out of a generateContent response, tolerating the
 * multi-part shape the API can return.
 */
function extractResponseText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
    .trim();
}

/**
 * Auto-repairs truncated or cut-off model JSON responses.
 * When extensive RFQs (e.g. 100-500 line items) reach the model's output token ceiling
 * (finishReason === 'MAX_TOKENS'), the response is abruptly truncated midway through an item.
 * This parser isolates the last fully completed item in the "items" array, safely closes the array
 * and parent document object, and salvages all extracted items without failing the entire request.
 */
function repairTruncatedJson(candidate) {
  if (!candidate || typeof candidate !== 'string') return null;

  let text = candidate.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();

  const firstBrace = text.indexOf('{');
  if (firstBrace === -1) return null;
  text = text.slice(firstBrace).trim();

  // Try direct parse first
  try {
    return JSON.parse(text);
  } catch { }

  // 1. Array-level truncation repair: look for "items" or "lineItems" array
  const itemsKeyMatch = text.match(/"(?:items|lineItems)"\s*:\s*\[/);
  if (itemsKeyMatch && typeof itemsKeyMatch.index === 'number') {
    const arrayStart = itemsKeyMatch.index + itemsKeyMatch[0].length;
    let searchPos = text.length;
    while (searchPos > arrayStart) {
      const lastClose = Math.max(text.lastIndexOf('}', searchPos), text.lastIndexOf(']', searchPos));
      if (lastClose <= arrayStart) break;

      const prefix = text.slice(0, lastClose + 1);
      const testCandidate = prefix.replace(/,\s*$/, '') + '\n  ]\n}';
      try {
        const parsed = JSON.parse(testCandidate);
        const candidateItems = parsed?.items || parsed?.lineItems;
        if (parsed && typeof parsed === 'object' && Array.isArray(candidateItems) && candidateItems.length > 0) {
          if (!parsed.items) parsed.items = candidateItems;
          return parsed;
        }
      } catch {
        try {
          const cleaned = testCandidate.replace(/,(\s*[}\]])/g, '$1');
          const parsed = JSON.parse(cleaned);
          const candidateItems = parsed?.items || parsed?.lineItems;
          if (parsed && typeof parsed === 'object' && Array.isArray(candidateItems) && candidateItems.length > 0) {
            if (!parsed.items) parsed.items = candidateItems;
            return parsed;
          }
        } catch { }
      }
      searchPos = lastClose - 1;
    }
  }

  // 2. Generic structural recovery: count unclosed brackets/braces
  let openBraces = 0;
  let openBrackets = 0;
  let inString = false;
  let escaped = false;
  let lastSafePos = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === '{') openBraces++;
      else if (ch === '}') {
        openBraces--;
        lastSafePos = i;
      } else if (ch === '[') openBrackets++;
      else if (ch === ']') {
        openBrackets--;
        lastSafePos = i;
      }
    }
  }

  if (openBraces > 0 || openBrackets > 0) {
    let cleanText = text;
    if (inString) cleanText += '"';
    cleanText = cleanText.replace(/,\s*$/, '');
    const closure = ']'.repeat(Math.max(0, openBrackets)) + '}'.repeat(Math.max(0, openBraces));
    try {
      const parsed = JSON.parse(cleanText + closure);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      if (lastSafePos > 0) {
        const prefix = text.slice(0, lastSafePos + 1).replace(/,\s*$/, '');
        try {
          const parsed = JSON.parse(prefix + closure);
          if (parsed && typeof parsed === 'object') return parsed;
        } catch { }
      }
    }
  }

  return null;
}

/**
 * Parse the model's reply into an object.
 *
 * Models occasionally wrap JSON in a ```json fence despite being told not to, so
 * the fence is stripped and the outermost object is isolated before parsing.
 * Anything still unparseable undergoes truncation recovery to salvage line items.
 */
function parseExtractionJson(text) {
  if (!text) return null;

  let candidate = text.trim();
  const fenced = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidate = fenced[1].trim();

  const firstBrace = candidate.indexOf('{');
  if (firstBrace === -1) return null;

  const lastBrace = candidate.lastIndexOf('}');
  if (lastBrace > firstBrace) {
    const isolated = candidate.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(isolated);
    } catch {
      try {
        const repaired = isolated.replace(/,(\s*[}\]])/g, '$1');
        return JSON.parse(repaired);
      } catch {
        // Fall through to truncation recovery
      }
    }
  }

  return repairTruncatedJson(candidate);
}

function normalizeOptionalText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOtherInformation(value) {
  if (Array.isArray(value)) {
    const cleaned = value
      .map((entry) => (entry !== null && entry !== undefined ? String(entry).trim() : ''))
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : null;
  }
  const single = normalizeOptionalText(value);
  return single ? [single] : null;
}

/**
 * Map the model's item shape onto the raw row shape rfqIngestionService expects.
 *
 * A row with no description cannot be quoted against and is dropped here. A null
 * quantity is passed through as null, so the ingestion layer reports it as missing
 * and never fills in a quantity of 1.
 */
function toRawLineItems(parsed) {
  const items = Array.isArray(parsed?.items)
    ? parsed.items
    : (Array.isArray(parsed?.lineItems) ? parsed.lineItems : []);
  const docDate = typeof parsed?.deliveryDate === 'string' ? parsed.deliveryDate.trim() : '';

  return items
    .map((item) => {
      if (Array.isArray(item)) {
        let [rawDesc, rawQty, rawUnit, rawSpec, rawUnitPrice, rawTotalPrice, p6, p7, p8, p9, p10] = item;
        const itemName = typeof rawDesc === 'string' ? rawDesc.trim() : (rawDesc !== null && rawDesc !== undefined ? String(rawDesc).trim() : '');
        if (!itemName || isNonItemSummaryRow(itemName)) return null;

        let rawBrand = '';
        let rawCat = '';
        let rawDate = '';
        let rawLoc = '';

        if (p6 !== undefined && p6 !== null) {
          const str6 = String(p6).trim();
          if (taxonomyPairForMinor(str6) || canonicalMajor(str6)) {
            rawCat = str6;
            if (p7) rawDate = String(p7).trim();
            if (p8) rawLoc = String(p8).trim();
          } else {
            rawBrand = str6;
            if (p7 !== undefined && p7 !== null) {
              const str7 = String(p7).trim();
              if (taxonomyPairForMinor(str7) || canonicalMajor(str7)) {
                rawCat = str7;
                if (p8) rawDate = String(p8).trim();
                if (p9) rawLoc = String(p9).trim();
              } else {
                rawDate = str7;
                if (p8) rawLoc = String(p8).trim();
              }
            }
          }
        }

        let qty = typeof rawQty === 'number' && Number.isFinite(rawQty) ? (rawQty > 0 ? rawQty : null) : parseValidQuantity(rawQty);
        let unit = typeof rawUnit === 'string' ? rawUnit.trim() : (rawUnit !== null && rawUnit !== undefined ? String(rawUnit).trim() : '');

        // Detect swapped quantity and unit positions: e.g. ["Item", "Nos", 10, ...]
        if (qty === null && unit) {
          const swappedQty = parseValidQuantity(unit);
          if (swappedQty !== null) {
            qty = swappedQty;
            unit = typeof rawQty === 'string' ? rawQty.trim() : '';
          }
        }

        // The model's own "unit" field is not trusted blindly: a spec token like
        // "16GB" or "2.5GHz" is sometimes echoed into "unit" instead of left in the
        // specification, and that is a product attribute, not a purchase unit of
        // measure. normalizeUnit() rejects DIMENSION_EXCLUSIONS (GB, GHz, mm, V, ...),
        // so a rejected value is discarded here rather than kept as-is.
        if (unit) unit = normalizeUnit(unit) || '';

        if (!unit) {
          const extracted = extractUnitFromText(rawQty) || extractUnitFromText(itemName) || extractUnitFromText(rawSpec) || '';
          unit = normalizeUnit(extracted) || '';
        }

        if (!unit && qty !== null && qty > 0) {
          unit = 'Nos';
        }

        const row = {
          itemName,
          quantity: qty,
          unit,
          technicalSpecs: typeof rawSpec === 'string' ? rawSpec.trim() : '',
          category: rawCat,
          targetDate: typeof rawDate === 'string' && rawDate.trim() ? rawDate.trim() : docDate,
          unitPrice: normalizeAmount(rawUnitPrice),
          totalPrice: normalizeAmount(rawTotalPrice),
        };
        if (rawBrand) row.brand = String(rawBrand).trim();
        if (typeof p10 === 'string' && p10.trim()) row.remarks = p10.trim();
        if (rawLoc || parsed?.deliveryLocation) row.deliveryLocation = String(rawLoc || parsed.deliveryLocation).trim();
        if (parsed?.deliveryCity) row.deliveryCity = String(parsed.deliveryCity).trim();
        if (parsed?.deliveryState) row.deliveryState = String(parsed.deliveryState).trim();
        if (parsed?.deliveryPincode) row.deliveryPincode = String(parsed.deliveryPincode).trim();
        return row;
      }

      const rawItemDesc =
        item?.d ||
        item?.itemDescription ||
        item?.itemName ||
        item?.description ||
        item?.product ||
        item?.particulars ||
        item?.item ||
        item?.material ||
        item?.itemDetails ||
        '';
      const itemName = typeof rawItemDesc === 'string' ? rawItemDesc.trim() : String(rawItemDesc || '').trim();
      if (!itemName || isNonItemSummaryRow(itemName)) return null;

      const rawItemQty =
        item?.q ??
        item?.quantity ??
        item?.qty ??
        item?.Quantity ??
        item?.QTY ??
        item?.orderQty ??
        item?.purchaseQty ??
        item?.count ??
        item?.reqQty ??
        item?.requiredQuantity;
      let rawItemUnit =
        item?.u ??
        item?.unit ??
        item?.uom ??
        item?.UOM ??
        item?.unitOfMeasure ??
        item?.unit_of_measure ??
        item?.Unit ??
        item?.units ??
        item?.measure;

      let qty = typeof rawItemQty === 'number' && Number.isFinite(rawItemQty) ? (rawItemQty > 0 ? rawItemQty : null) : parseValidQuantity(rawItemQty);
      let unit = typeof rawItemUnit === 'string' ? rawItemUnit.trim() : (rawItemUnit !== null && rawItemUnit !== undefined ? String(rawItemUnit).trim() : '');

      if (qty === null && unit) {
        const swappedQty = parseValidQuantity(unit);
        if (swappedQty !== null) {
          qty = swappedQty;
          unit = typeof rawItemQty === 'string' ? rawItemQty.trim() : '';
        }
      }

      // Same rule as the compact-array branch above: do not trust the model's own
      // "unit" value as-is — reject a spec/dimension token (e.g. "GB", "GHz") that
      // was echoed into it instead of a real unit of measure.
      if (unit) unit = normalizeUnit(unit) || '';

      const rawObjSpec = item?.s ?? item?.specification ?? item?.technicalSpecs ?? item?.specs;
      if (!unit) {
        const extracted = extractUnitFromText(rawItemQty) || extractUnitFromText(itemName) || extractUnitFromText(rawObjSpec) || '';
        unit = normalizeUnit(extracted) || '';
      }

      if (!unit && qty !== null && qty > 0) {
        unit = 'Nos';
      }

      const rawObjMinor = item?.mc ?? item?.minorCategory;
      const rawObjDate = item?.dt ?? item?.targetDate;
      const row = {
        itemName,
        quantity: qty,
        unit,
        technicalSpecs: typeof rawObjSpec === 'string' ? rawObjSpec.trim() : '',
        category: typeof item?.category === 'string' ? item.category.trim() : (typeof rawObjMinor === 'string' ? rawObjMinor.trim() : ''),
        targetDate: typeof rawObjDate === 'string' && rawObjDate.trim() ? rawObjDate.trim() : docDate,
        unitPrice: normalizeAmount(item?.up ?? item?.unitPrice ?? item?.rate ?? item?.price),
        totalPrice: normalizeAmount(item?.tp ?? item?.totalPrice ?? item?.total ?? item?.amount),
      };

      if (typeof rawObjMinor === 'string' && rawObjMinor.trim()) {
        row.minorCategory = rawObjMinor.trim();
      }
      if (typeof item?.majorCategory === 'string' && item.majorCategory.trim()) {
        row.majorCategory = item.majorCategory.trim();
      }

      const rawObjBrand = item?.b || item?.brand || item?.make || item?.manufacturer;
      if (rawObjBrand) row.brand = String(rawObjBrand).trim();
      if (item?.deliveryCity || parsed?.deliveryCity) {
        row.deliveryCity = String(item?.deliveryCity || parsed.deliveryCity).trim();
      }
      if (item?.deliveryState || parsed?.deliveryState) {
        row.deliveryState = String(item?.deliveryState || parsed.deliveryState).trim();
      }
      if (item?.deliveryPincode || parsed?.deliveryPincode) {
        row.deliveryPincode = String(item?.deliveryPincode || parsed.deliveryPincode).trim();
      }
      const rawObjLoc = item?.loc || item?.deliveryLocation || parsed?.deliveryLocation;
      if (rawObjLoc) {
        row.deliveryLocation = String(rawObjLoc).trim();
      }
      const rawObjRemarks = item?.rm ?? item?.remarks ?? item?.remark;
      if (typeof rawObjRemarks === 'string' && rawObjRemarks.trim()) {
        row.remarks = rawObjRemarks.trim();
      }

      return row;
    })
    .filter((item) => item !== null && item.itemName !== '');
}

/**
 * The category instruction block, listing only names held in the category master.
 * The model may not invent a category: a stated category that matches nothing in
 * the master comes back null, and classification then falls back to the items.
 */
function categoryPromptBlock() {
  const { majors, minors } = taxonomyCategoryNames();
  if (majors.length === 0 && minors.length === 0) return '';
  return `

CATEGORY LIST
Category extraction is MANDATORY. Both majorCategory and minorCategory MUST be determined from the CATEGORY LIST.
- "minorCategory" extraction is MANDATORY and MUST NEVER be null or empty. Choose the single best-fitting minor category copied exactly from the Minor categories list below that best characterizes the procurement requirement or items.
- "majorCategory" is MANDATORY and MUST NEVER be null or empty. Choose the corresponding major category copied exactly from the Major categories list below.
- "category" MUST also be set (to the chosen minorCategory or majorCategory).
- If the document explicitly states a procurement category (for example "Category: Civil Works" or "Pumps"), map it to the corresponding major and minor categories from this list.
- If the document does not explicitly state a category, you MUST infer both majorCategory and minorCategory from the line items, materials, equipment, or service descriptions.
- Never invent a category or use any name outside this list.
Major categories: ${majors.join(' | ')}
Minor categories: ${minors.join(' | ')}`;
}

/**
 * Infer the best-fitting major category from line items when the model returned null or unclassified.
 * In all category creation flows, category generation is mandatory from our list and should never be null.
 */
function inferCategoryFromLineItems(lineItems = []) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) return null;
  const majorCounts = {};

  for (const item of lineItems) {
    const rawCat = (item.minorCategory || item.category || '').trim();
    if (rawCat && !isGenericCategory(rawCat)) {
      const pair = taxonomyPairForMinor(rawCat);
      const major = canonicalMajor(rawCat) || (pair ? pair.major : null);
      if (major) {
        majorCounts[major] = (majorCounts[major] || 0) + 2;
      }
    }
    const match = matchByKeyword(`${item.itemName || ''} ${item.technicalSpecs || ''}`);
    if (match && match.major) {
      majorCounts[match.major] = (majorCounts[match.major] || 0) + 1;
    }
  }

  const sorted = Object.entries(majorCounts).sort((a, b) => b[1] - a[1]);
  if (sorted.length > 0 && sorted[0][0]) {
    return sorted[0][0];
  }
  return 'Others – New Product';
}

/**
 * Infer the best-fitting minor category from line items when the model returned null or unclassified.
 * Minor category extraction is mandatory in AI extraction flows and should never be null.
 */
function inferMinorCategoryFromLineItems(lineItems = [], resolvedMajor = null) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    return resolvedMajor ? defaultMinorForMajor(resolvedMajor) : defaultMinorForMajor('Others – New Product');
  }
  const minorCounts = {};

  for (const item of lineItems) {
    const rawMinor = (item.minorCategory || item.category || '').trim();
    if (rawMinor && !isGenericCategory(rawMinor)) {
      const pair = taxonomyPairForMinor(rawMinor);
      if (pair && pair.minor) {
        if (!resolvedMajor || isMinorUnderMajor(resolvedMajor, pair.minor)) {
          minorCounts[pair.minor] = (minorCounts[pair.minor] || 0) + 3;
        }
      }
    }
    const match = matchByKeyword(`${item.itemName || ''} ${item.technicalSpecs || ''}`);
    if (match && match.minor) {
      if (!resolvedMajor || isMinorUnderMajor(resolvedMajor, match.minor)) {
        minorCounts[match.minor] = (minorCounts[match.minor] || 0) + 2;
      }
    }
  }

  const sorted = Object.entries(minorCounts).sort((a, b) => b[1] - a[1]);
  if (sorted.length > 0 && sorted[0][0]) {
    return sorted[0][0];
  }

  return resolvedMajor ? defaultMinorForMajor(resolvedMajor) : defaultMinorForMajor('Others – New Product');
}

/**
 * Build the generateContent request body using top-level `system_instruction`
 * (enabling Gemini implicit prefix caching for the static prompt + 305-category
 * taxonomy) and compact row-array JSON mode (avoiding constrained-decoding
 * early-termination collapse on multi-page PDFs while cutting output tokens ~3x).
 */
function buildRequestBody({ documentText, inlineData, mimeType, fileName, additionalInlineParts = [], pageRangeLabel = '', allowMissingQuantity = false }) {
  const promptTemplate = allowMissingQuantity
    ? EXTRACTION_PROMPT.replace(VALID_LINE_ITEM_RULES_STRICT, VALID_LINE_ITEM_RULES_EMAIL)
    : EXTRACTION_PROMPT;
  const systemText = promptTemplate + categoryPromptBlock();
  const parts = [];

  if (fileName) {
    parts.push({ text: `DOCUMENT FILE NAME: ${fileName}` });
  }
  if (pageRangeLabel) {
    parts.push({
      text: `${pageRangeLabel}: Extract EVERY SINGLE procurement line item from every page in this range from top to bottom. Do NOT stop early, do NOT skip rows, and do NOT summarize.`,
    });
  } else if (inlineData || documentText || (Array.isArray(additionalInlineParts) && additionalInlineParts.length > 0)) {
    parts.push({
      text: 'Extract EVERY SINGLE procurement line item across ALL pages and sections of the supplied document. Do NOT stop after page 1, do NOT truncate, and do NOT summarize.',
    });
  }
  if (documentText) {
    parts.push({ text: `DOCUMENT TEXT:\n${documentText}` });
  }
  if (inlineData) {
    parts.push({ inline_data: { mime_type: mimeType, data: inlineData } });
  }
  if (Array.isArray(additionalInlineParts)) {
    for (const part of additionalInlineParts) {
      if (part && part.inlineData && part.mimeType) {
        if (part.fileName) {
          parts.push({ text: `[IMAGE/DOCUMENT ATTACHMENT: ${part.fileName}]` });
        }
        parts.push({ inline_data: { mime_type: part.mimeType, data: part.inlineData } });
      }
    }
  }
  if (parts.length === 0) {
    parts.push({ text: 'Extract procurement line items.' });
  }

  return {
    system_instruction: {
      parts: [{ text: systemText }],
    },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: GEMINI_CONFIG.TEMPERATURE,
      response_mime_type: 'application/json',
      max_output_tokens: 65536,
    },
  };
}

/**
 * Split oversized unstructured document text cleanly along line boundaries so
 * large Word/text BOQs extract in bounded-parallel chunks without attention drop
 * or lazy-stopping on >50-item lists.
 */
function splitTextIntoChunks(
  text,
  maxChunkChars = SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_CHARS,
  maxChunkLines = SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_LINES || 50
) {
  if (!text || typeof text !== 'string') return [];
  const lines = text.split('\n');
  if (text.length <= maxChunkChars && lines.length <= maxChunkLines) return [text];

  const chunks = [];
  let current = [];
  let currentLen = 0;

  for (const line of lines) {
    const addition = line.length + 1;
    if (current.length > 0 && (currentLen + addition > maxChunkChars || current.length >= maxChunkLines)) {
      chunks.push(current.join('\n'));
      current = [line];
      currentLen = addition;
    } else {
      current.push(line);
      currentLen += addition;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join('\n'));
  }
  return chunks;
}

let activeKeyIndex = 0;
let roundRobinKeyIndex = 0;
const modelKeyIndices = new Map();
const keyCooldowns = new Map();
let activeModelIndex = 0;
let activeEmailModelIndex = 0;

function getTierModelIndex(tier) {
  if (tier === 'email') return activeEmailModelIndex;
  if (tier === 'fast') return 0;
  return activeModelIndex;
}

function setTierModelIndex(tier, modelIdx, recordFailover = false) {
  if (tier === 'fast') return;
  if (tier === 'email') {
    if (recordFailover || modelIdx !== activeEmailModelIndex) {
      lastFailoverTimestamp = modelIdx > 0 ? Date.now() : 0;
    }
    activeEmailModelIndex = modelIdx;
    return;
  }
  if (recordFailover || modelIdx !== activeModelIndex) {
    lastFailoverTimestamp = modelIdx > 0 ? Date.now() : 0;
  }
  activeModelIndex = modelIdx;
}

function resolveTierPerModelTimeout(tier) {
  if (tier === 'fast') return Number(GEMINI_CONFIG.FAST_TASK_TIMEOUT_MS) || 0;
  if (tier === 'email') return Number(GEMINI_CONFIG.EMAIL_PER_MODEL_TIMEOUT_MS) || 0;
  return Number(GEMINI_CONFIG.PER_MODEL_TIMEOUT_MS) || 0;
}
function getQuotaDate(at = new Date()) {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const parts = Object.fromEntries(dateParts.map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// The first timezone-aware Intl call loads ICU zone data (~120ms of Worker
// startup CPU), so the load-time quota date is resolved on first check instead,
// still from the moment the module loaded.
const moduleLoadedAt = new Date();
let lastResetDate;
let lastFailoverTimestamp = 0;

/**
 * Checks if a new day has arrived (or the TTL has expired) and automatically
 * restores activeModelIndex, activeKeyIndex, and roundRobinKeyIndex to 0 so fresh daily
 * quotas on the primary model can be used.
 */
function checkDailyModelReset() {
  const today = getQuotaDate();
  const now = Date.now();
  const ttlMs = GEMINI_CONFIG.MODEL_RESET_TTL_MS || 24 * 60 * 60 * 1000;

  if (lastResetDate === undefined) lastResetDate = getQuotaDate(moduleLoadedAt);
  const isNewDay = lastResetDate !== today;
  const isTtlExpired = lastFailoverTimestamp > 0 && now - lastFailoverTimestamp >= ttlMs;

  const hasRotatedModelKey = [...modelKeyIndices.values()].some((index) => index !== 0);
  if ((isNewDay || isTtlExpired) && (activeModelIndex !== 0 || activeEmailModelIndex !== 0 || activeKeyIndex !== 0 || roundRobinKeyIndex !== 0 || hasRotatedModelKey)) {
    const chain = resolveModelChain();
    logger.info(
      `Gemini daily quota reset: restoring active model index from ${activeModelIndex} to 0 (${chain[0]}) and active key index to 0.`,
      { previousModelIndex: activeModelIndex, previousEmailModelIndex: activeEmailModelIndex, date: today, reason: isNewDay ? 'new_day' : 'ttl_expired' },
      'GEMINI'
    );
    activeModelIndex = 0;
    activeEmailModelIndex = 0;
    activeKeyIndex = 0;
    roundRobinKeyIndex = 0;
    modelKeyIndices.clear();
    clearKeyCooldowns();
    lastResetDate = today;
    lastFailoverTimestamp = 0;
    return true;
  }
  if (isNewDay) {
    lastResetDate = today;
  }
  return false;
}

/**
 * Advances and returns the next sequential round-robin key index across incoming requests.
 * Distributes requests evenly across multiple API keys to multiply available rate limits
 * on free-tier accounts.
 */
function getNextRoundRobinKeyIndex() {
  checkDailyModelReset();
  const keys = resolveApiKeys();
  if (keys.length === 0) return 0;
  const currentIndex = ((roundRobinKeyIndex % keys.length) + keys.length) % keys.length;
  roundRobinKeyIndex = (currentIndex + 1) % keys.length;
  activeKeyIndex = currentIndex;
  return currentIndex;
}

function getRoundRobinKeyIndex() {
  checkDailyModelReset();
  const keys = resolveApiKeys();
  if (keys.length === 0) return 0;
  return ((roundRobinKeyIndex % keys.length) + keys.length) % keys.length;
}

function setRoundRobinKeyIndex(idx) {
  const keys = resolveApiKeys();
  const total = keys.length || 1;
  const normalized = Number(idx) || 0;
  roundRobinKeyIndex = ((normalized % total) + total) % total;
  activeKeyIndex = roundRobinKeyIndex;
}

function resetRoundRobinKeyIndex() {
  roundRobinKeyIndex = 0;
  activeKeyIndex = 0;
}

function getActiveKeyIndex() {
  checkDailyModelReset();
  return activeKeyIndex;
}

function setActiveKeyIndex(idx) {
  activeKeyIndex = Number(idx) || 0;
  roundRobinKeyIndex = activeKeyIndex;
  modelKeyIndices.clear();
  for (const model of resolveModelChain()) {
    modelKeyIndices.set(model, activeKeyIndex);
  }
}

function getActiveModelIndex() {
  checkDailyModelReset();
  return activeModelIndex;
}

function setActiveModelIndex(idx) {
  activeModelIndex = Number(idx) || 0;
  if (activeModelIndex > 0) {
    lastFailoverTimestamp = Date.now();
  }
}

function resetActiveModelIndex() {
  activeModelIndex = 0;
  activeEmailModelIndex = 0;
  activeKeyIndex = 0;
  roundRobinKeyIndex = 0;
  modelKeyIndices.clear();
  clearKeyCooldowns();
  lastFailoverTimestamp = 0;
  lastResetDate = getQuotaDate();
}

function setLastResetDate(dateStr) {
  lastResetDate = String(dateStr || '');
}

function setLastFailoverTimestamp(ts) {
  lastFailoverTimestamp = Number(ts) || 0;
}

/**
 * Configure extraction to start with fallback models.
 * Used when the primary model encounters 503 or overload issues.
 */
function startWithFallbackModels() {
  const chain = resolveModelChain();
  if (chain.length > 1) {
    activeModelIndex = 1;
    lastFailoverTimestamp = Date.now();
  }
}

function resolveExtractionFailureStatus(failures) {
  const attemptedFailures = failures.filter((failure) => !failure.startsWith('skipped '));
  if (
    attemptedFailures.length > 0 &&
    attemptedFailures.every((failure) => /\bresponded 429\b|quota|resource_exhausted|rate.?limit/i.test(failure))
  ) {
    return EXTRACTION_STATUS.QUOTA_EXCEEDED;
  }
  return EXTRACTION_STATUS.AI_FAILED;
}

function getMinimumAttemptMs() {
  const value = Number(GEMINI_CONFIG.MIN_ATTEMPT_MS);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function getBackoffMs(retry) {
  if (process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID)) {
    return 0;
  }
  return Math.min(1000 * Math.pow(2, retry), 5000);
}

// In test environment, allow cooldown to be bypassed if all keys in the pool have been cooled down
function isKeyInCooldown(apiKey) {
  const cooldownMs = Number.isFinite(GEMINI_CONFIG.KEY_COOLDOWN_MS) ? GEMINI_CONFIG.KEY_COOLDOWN_MS : 60000;
  if (cooldownMs <= 0) return false;
  const expiry = keyCooldowns.get(apiKey);
  if (!expiry) return false;
  if (Date.now() >= expiry) {
    keyCooldowns.delete(apiKey);
    return false;
  }
  return true;
}

function markKeyCooldown(apiKey, cooldownMs = (Number.isFinite(GEMINI_CONFIG.KEY_COOLDOWN_MS) ? GEMINI_CONFIG.KEY_COOLDOWN_MS : 60000)) {
  if (cooldownMs <= 0) return;
  keyCooldowns.set(apiKey, Date.now() + cooldownMs);
}

function clearKeyCooldowns() {
  keyCooldowns.clear();
}

function getKeyCooldowns() {
  return new Map(keyCooldowns);
}

function isRateLimitError(status, message = '') {
  if (status === 429) return true;
  return /429|quota|resource_exhausted|rate.?limit|too many requests/i.test(message);
}

function isLocationUnsupportedError(status, message = '') {
  const msg = String(message || '');
  return /user location is not supported|location is not supported|failed_precondition/i.test(msg);
}

function isNonRetryableError(status, message = '') {
  const msg = String(message || '');
  // User location and precondition failures are infrastructure/network restrictions, NOT document client payload errors.
  // They must rotate to subsequent keys or fallback models instead of aborting.
  if (isLocationUnsupportedError(status, msg)) {
    return false;
  }
  if (status === 400) return true;
  return /invalid argument|bad request|unsupported format|malformed/i.test(msg);
}

function safeKeyLabel(keyIdx, totalKeys) {
  return `Key #${keyIdx + 1}/${totalKeys}`;
}

/**
 * Call one model, returning its parsed JSON or throwing so the caller can try
 * the next model in the chain. Supports multiple API keys with recursive loop failover,
 * rate-limit cooldowns, exponential backoff, safe key logging and speed optimizations.
 */
async function callModel(
  model,
  requestBody,
  timeoutMs = GEMINI_CONFIG.REQUEST_TIMEOUT_MS,
  deadline = null,
  preferredKeyIndex = null,
  tier = 'extraction'
) {
  const url = `${GEMINI_CONFIG.BASE_URL}/${model}:generateContent`;
  const keys = resolveApiKeys();
  if (keys.length === 0) {
    throw new Error('No Gemini API key available');
  }

  const isTimeoutDisabled = GEMINI_CONFIG.DISABLE_TIMEOUT || process.env.GEMINI_DISABLE_TIMEOUT === 'true';
  const effectiveDeadline = isTimeoutDisabled ? null : deadline;

  const maxAttempts = Math.min(
    keys.length,
    GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL && GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL > 0
      ? GEMINI_CONFIG.MAX_KEY_ATTEMPTS_PER_MODEL
      : keys.length
  );
  const chain = resolveModelChain();
  const startKeyIndex = preferredKeyIndex !== null && preferredKeyIndex !== undefined
    ? Number(preferredKeyIndex)
    : modelKeyIndices.has(model)
      ? modelKeyIndices.get(model)
      : chain.includes(model) ? 0 : activeKeyIndex;

  let lastError = null;
  let attemptsMade = 0;

  for (let step = 0; step < keys.length && attemptsMade < maxAttempts; step++) {
    const keyIdx = (startKeyIndex + step) % keys.length;
    const apiKey = keys[keyIdx];

    // Check if key is currently in rate-limit cooldown
    if (isKeyInCooldown(apiKey)) {
      const hasOtherEligibleKeys = keys.some((k) => !isKeyInCooldown(k));
      if (hasOtherEligibleKeys) {
        continue;
      }
    }

    attemptsMade++;

    if (!isTimeoutDisabled && effectiveDeadline && Date.now() >= effectiveDeadline - getMinimumAttemptMs()) {
      logger.warn(
        `[GEMINI_API] Extraction time budget exhausted before trying key attempt ${attemptsMade}/${maxAttempts} for ${model}`,
        { model, attempt: attemptsMade, maxAttempts },
        'GEMINI'
      );
      throw new Error(`Gemini ${model} extraction time budget exhausted: request exceeded the shared extraction time budget`);
    }

    const keyLabel = safeKeyLabel(keyIdx, keys.length);
    const maskedKey = maskApiKey(apiKey);

    const configuredTimeout = Number(timeoutMs);
    const perModelTimeout = !isTimeoutDisabled && Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : null;
    const deadlineRemaining = (!isTimeoutDisabled && effectiveDeadline) ? effectiveDeadline - Date.now() : null;
    if (!isTimeoutDisabled && deadlineRemaining !== null && deadlineRemaining <= 0) {
      logger.warn(
        `[GEMINI_API] Extraction time budget exhausted before request dispatch for ${model}`,
        { model, keyIndex: keyIdx + 1, totalKeys: keys.length, maskedKey },
        'GEMINI'
      );
      throw new Error(`Gemini ${model} extraction time budget exhausted: request exceeded the shared extraction time budget`);
    }

    const requestTimeout = deadlineRemaining === null
      ? perModelTimeout
      : perModelTimeout === null
        ? deadlineRemaining
        : Math.min(perModelTimeout, deadlineRemaining);

    const controller = new AbortController();
    let operationBudgetExpired = false;
    const timer = (!isTimeoutDisabled && requestTimeout && requestTimeout > 0)
      ? setTimeout(() => {
        operationBudgetExpired = Boolean(effectiveDeadline && (perModelTimeout === null || (deadlineRemaining !== null && deadlineRemaining <= perModelTimeout)));
        controller.abort();
      }, requestTimeout)
      : null;

    logger.info(
      `[GEMINI_API] Dispatching request to ${model} (${keyLabel} [${maskedKey}], attempt ${attemptsMade}/${maxAttempts})`,
      {
        model,
        keyIndex: keyIdx + 1,
        totalKeys: keys.length,
        maskedKey,
        attempt: attemptsMade,
        maxAttempts,
        timeoutMs: requestTimeout,
        url,
      },
      'GEMINI'
    );
    const startTime = Date.now();

    try {
      const modelPayload = { ...requestBody };
      if (modelPayload.generationConfig) {
        const thinkingConfig = resolveThinkingConfig(model, tier);
        modelPayload.generationConfig = {
          ...modelPayload.generationConfig,
          ...(thinkingConfig ? { thinkingConfig } : {}),
        };
      }

      let res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(modelPayload),
        signal: controller.signal,
      });

      // Compatibility safety net: if a model rejects thinkingConfig (e.g. "Thinking level MINIMAL is not supported")
      // or response_schema with HTTP 400, strip ONLY the rejected optional field and retry once cleanly.
      if (res && res.status === 400 && modelPayload.generationConfig) {
        const firstDetail = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        const isThinkingRejection = /thinking[\s_-]*(?:config|level|budget)/i.test(firstDetail);
        const isSchemaRejection = /response[\s_-]*schema/i.test(firstDetail);
        if (isThinkingRejection || isSchemaRejection) {
          const fallbackGenConfig = { ...modelPayload.generationConfig };
          if (isThinkingRejection) delete fallbackGenConfig.thinkingConfig;
          if (isSchemaRejection) delete fallbackGenConfig.response_schema;
          logger.warn(
            `[GEMINI_API] Gemini ${model} rejected optional generationConfig field; retrying once without rejected option`,
            { model, strippedThinking: isThinkingRejection, strippedSchema: isSchemaRejection, detail: firstDetail.slice(0, 300) },
            'GEMINI'
          );
          res = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({ ...modelPayload, generationConfig: fallbackGenConfig }),
            signal: controller.signal,
          });
        } else {
          // Preserve response body for downstream logging since res.text() was consumed.
          res = {
            ok: false,
            status: 400,
            statusText: res.statusText,
            text: async () => firstDetail,
          };
        }
      }

      const durationMs = Date.now() - startTime;

      if (!res || !res.ok) {
        const status = res ? res.status : 503;
        const detail = res && typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        const errorMsg = `Gemini ${model} responded ${status}: ${detail.slice(0, 200)}`;

        logger.warn(
          `[GEMINI_API] Gemini ${model} HTTP ${status} ${res?.statusText || ''} (${durationMs}ms) using ${keyLabel} [${maskedKey}]`,
          {
            model,
            status,
            statusText: res?.statusText,
            durationMs,
            keyIndex: keyIdx + 1,
            totalKeys: keys.length,
            maskedKey,
            errorDetail: detail.slice(0, 1000),
          },
          'GEMINI'
        );

        // 1. Non-retryable error (e.g. 400 Bad Request): abort key rotation immediately
        if (isNonRetryableError(status, detail)) {
          logger.warn(
            `Gemini ${model} returned non-retryable error (${status}). Aborting key rotation.`,
            { status, model },
            'GEMINI'
          );
          const err = new Error(errorMsg);
          err.status = status;
          throw err;
        }

        // 2. Rate limit / quota exceeded (429 / RESOURCE_EXHAUSTED): mark cooldown
        if (isRateLimitError(status, detail)) {
          const cooldownMs = GEMINI_CONFIG.KEY_COOLDOWN_MS || 60000;
          if (cooldownMs > 0) {
            markKeyCooldown(apiKey, cooldownMs);
          }
          if (/exceeded your current quota|check your plan and billing/i.test(detail)) {
            logger.warn(
              `Gemini model ${model} reached project-level quota limit (${status}). Skipping redundant key attempts and failing over to next model immediately.`,
              { model, keyIndex: keyIdx + 1, totalKeys: keys.length },
              'GEMINI'
            );
            const err = new Error(errorMsg);
            err.status = status;
            err.skipKeyRetry = true;
            throw err;
          }
          logger.warn(
            `Gemini API ${keyLabel} reached quota/rate limit (HTTP ${status}). Marked unavailable for ${cooldownMs}ms cooldown. Failing over to next key...`,
            { keyIndex: keyIdx + 1, totalKeys: keys.length, model, status },
            'GEMINI'
          );
        } else if (isLocationUnsupportedError(status, detail)) {
          logger.warn(
            `Gemini API ${keyLabel} encountered location/precondition restriction for ${model} (${status}). Rotating to next key / fallback...`,
            { keyIndex: keyIdx + 1, totalKeys: keys.length, model, status },
            'GEMINI'
          );
        } else if (status === 503) {
          logger.warn(
            `Gemini model ${model} returned 503 Overloaded/Unavailable. Skipping redundant key rotation and failing over to next model immediately.`,
            { keyIndex: keyIdx + 1, totalKeys: keys.length, model, status },
            'GEMINI'
          );
          const err = new Error(errorMsg);
          err.status = 503;
          err.skipKeyRetry = true;
          throw err;
        } else {
          logger.warn(
            `Gemini API ${keyLabel} failed for ${model} (${status}). Rotating to next key...`,
            { keyIndex: keyIdx + 1, totalKeys: keys.length, model },
            'GEMINI'
          );
        }

        lastError = new Error(errorMsg);
        lastError.status = status;
        activeKeyIndex = (keyIdx + 1) % keys.length;
        modelKeyIndices.set(model, activeKeyIndex);
        if (attemptsMade < maxAttempts && (!effectiveDeadline || Date.now() < effectiveDeadline - getMinimumAttemptMs())) {
          continue;
        }
        throw lastError;
      }

      const payload = await res.json();
      const responseText = extractResponseText(payload);
      const promptTokens = payload?.usageMetadata?.promptTokenCount || null;
      const candidateTokens = payload?.usageMetadata?.candidatesTokenCount || null;
      const totalTokens = payload?.usageMetadata?.totalTokenCount || null;
      const finishReason = payload?.candidates?.[0]?.finishReason || null;

      logger.info(
        `[GEMINI_API] Gemini ${model} HTTP 200 OK (${durationMs}ms, ${responseText.length} chars) using ${keyLabel} [${maskedKey}]`,
        {
          model,
          durationMs,
          responseLength: responseText.length,
          finishReason,
          promptTokens,
          candidateTokens,
          totalTokens,
          keyIndex: keyIdx + 1,
          maskedKey,
        },
        'GEMINI'
      );

      const parsed = parseExtractionJson(responseText);
      if (!parsed) {
        logger.warn(
          `[GEMINI_API] Gemini ${model} returned no parseable JSON response (${durationMs}ms, finishReason: ${finishReason})`,
          {
            model,
            durationMs,
            rawSnippet: responseText.slice(0, 500),
            rawLength: responseText.length,
            finishReason,
          },
          'GEMINI'
        );
        const parseErr = new Error(`Gemini ${model} returned no parseable JSON`);
        // An unparseable response despite HTTP 200 means the model output formatting failed;
        // retrying other keys with the exact same model and prompt is redundant.
        parseErr.noKeyRetry = true;
        throw parseErr;
      }

      modelKeyIndices.set(model, keyIdx);
      activeKeyIndex = keyIdx;
      if (attemptsMade > 1 || keyIdx !== startKeyIndex) {
        logger.info(
          `Gemini failover succeeded with fallback ${keyLabel} for ${model}`,
          { keyIndex: keyIdx + 1, totalKeys: keys.length, model },
          'GEMINI'
        );
      }
      return parsed;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      if (err.name === 'AbortError') {
        if (operationBudgetExpired) {
          logger.warn(
            `[GEMINI_API] Request to ${model} exceeded shared extraction time budget (${durationMs}ms)`,
            { model, durationMs, abortFired: true, budgetMs: effectiveDeadline ? Math.max(0, requestTimeout || 0) : GEMINI_CONFIG.TOTAL_BUDGET_MS },
            'GEMINI'
          );
          throw new Error(`Gemini ${model} request exceeded the shared extraction time budget`);
        }
        logger.warn(
          `[GEMINI_API] Request to ${model} timed out or aborted (${durationMs}ms)`,
          { model, durationMs, abortFired: true, timeoutMs: requestTimeout },
          'GEMINI'
        );
        throw err;
      }

      if (err.skipKeyRetry || err.noKeyRetry || isNonRetryableError(null, err.message)) {
        throw err;
      }

      if (isRateLimitError(null, err.message)) {
        const cooldownMs = GEMINI_CONFIG.KEY_COOLDOWN_MS || 60000;
        if (cooldownMs > 0) {
          markKeyCooldown(apiKey, cooldownMs);
        }
        logger.warn(
          `Gemini API ${keyLabel} reached quota/rate limit: ${err.message}. Marked unavailable for ${cooldownMs}ms cooldown. Failing over to next key...`,
          { keyIndex: keyIdx + 1, totalKeys: keys.length, model },
          'GEMINI'
        );
      } else {
        logger.warn(
          `Gemini API ${keyLabel} failed for ${model}: ${err.message}. Rotating to next key...`,
          { keyIndex: keyIdx + 1, totalKeys: keys.length, model, error: err.message },
          'GEMINI'
        );
      }

      lastError = err;
      activeKeyIndex = (keyIdx + 1) % keys.length;
      modelKeyIndices.set(model, activeKeyIndex);
      if (attemptsMade < maxAttempts && (!effectiveDeadline || Date.now() < effectiveDeadline - getMinimumAttemptMs())) {
        continue;
      }

      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw lastError || new Error(`All ${keys.length} Gemini API keys failed or exhausted for model ${model}`);
}

/**
 * Extract line items from a document.
 *
 * Never throws: every failure mode is reported as a status the caller can act on.
 *
 * @param {Object} input
 * @param {string} [input.documentText] flattened text extracted by the client
 * @param {string} [input.inlineData] base64 document body for PDFs and images
 * @param {string} [input.mimeType] required when inlineData is supplied
 * @param {string} [input.fileName]
 * @returns {Promise<{status: string, lineItems: Array<Object>, model: string|null,
 *   documentTitle: string|null, category: string|null, deliveryDate: string|null,
 *   estimatedBudget: number|null, error: string|null}>}
 */
/**
 * Resolve taxonomy categories and assemble the canonical SUCCESS extraction result.
 * Shared across deterministic spreadsheet, AI schema-mapped spreadsheet, chunked text,
 * and standard multimodal Gemini extraction paths.
 */
function resolveExplicitCurrency(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toUpperCase();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(SUPPORTED_CURRENCY_MAP, trimmed)) {
    return trimmed;
  }
  if (/^(?:₹|RS\.?|RUPEES?)$/.test(trimmed)) return 'INR';
  if (/^(?:\$|US\$|US\s*DOLLARS?|DOLLARS?)$/.test(trimmed)) return 'USD';
  if (/^(?:€|EUROS?)$/.test(trimmed)) return 'EUR';
  if (/^(?:£|POUNDS?(?:\s+STERLING)?)$/.test(trimmed)) return 'GBP';
  if (/^(?:UAE\s*DIRHAMS?|DIRHAMS?)$/.test(trimmed)) return 'AED';
  return null;
}

function detectCurrencyFromText(text) {
  if (!text || typeof text !== 'string') return null;
  if (/\bAED\b|\bUAE\s*Dirhams?\b/i.test(text)) return 'AED';
  if (/£|\bGBP\b|\bPounds?\s+Sterling\b/i.test(text)) return 'GBP';
  if (/€|\bEUR\b/i.test(text)) return 'EUR';
  if (/[$]\s*[\d,]|[(]\s*\$\s*[)]|\bUSD\b|\bUS\s*Dollars?\b/i.test(text)) return 'USD';
  if (/₹|\bINR\b|\bRs\.?\s*[\d,]/i.test(text)) return 'INR';
  return null;
}

function finalizeExtractionResponse(parsed, lineItems, meta) {
  const safeParsed = parsed || {};
  let rawMajor = typeof safeParsed.majorCategory === 'string' && safeParsed.majorCategory.trim() ? safeParsed.majorCategory.trim() : null;
  let rawMinor = typeof safeParsed.minorCategory === 'string' && safeParsed.minorCategory.trim() ? safeParsed.minorCategory.trim() : null;
  const rawCat = typeof safeParsed.category === 'string' && safeParsed.category.trim() ? safeParsed.category.trim() : null;

  if (rawCat) {
    const pair = taxonomyPairForMinor(rawCat);
    if (pair) {
      if (!rawMinor) rawMinor = pair.minor;
      if (!rawMajor) rawMajor = pair.major;
    } else {
      const canonical = canonicalMajor(rawCat);
      if (canonical && !rawMajor) rawMajor = canonical;
    }
  }

  if (rawMinor) {
    const pair = taxonomyPairForMinor(rawMinor);
    if (pair) {
      rawMinor = pair.minor;
      if (!rawMajor) rawMajor = pair.major;
    }
  }

  const resolvedMajor =
    (rawMajor && canonicalMajor(rawMajor)) ||
    inferCategoryFromLineItems(lineItems) ||
    'Others – New Product';

  const resolvedMinor =
    (rawMinor && isMinorUnderMajor(resolvedMajor, rawMinor) ? rawMinor : null) ||
    inferMinorCategoryFromLineItems(lineItems, resolvedMajor);

  const docDate =
    typeof safeParsed.deliveryDate === 'string' && safeParsed.deliveryDate.trim()
      ? parseSpreadsheetDate(safeParsed.deliveryDate.trim())
      : lineItems.find((it) => it && it.targetDate)?.targetDate || meta.fallbackDeliveryDate || null;

  const docLocation = typeof safeParsed.deliveryLocation === 'string' && safeParsed.deliveryLocation.trim() ? safeParsed.deliveryLocation.trim() : null;
  const docCity = typeof safeParsed.deliveryCity === 'string' && safeParsed.deliveryCity.trim() ? safeParsed.deliveryCity.trim() : null;
  const docState = typeof safeParsed.deliveryState === 'string' && safeParsed.deliveryState.trim() ? safeParsed.deliveryState.trim() : null;
  const docPincode = typeof safeParsed.deliveryPincode === 'string' && safeParsed.deliveryPincode.trim() ? safeParsed.deliveryPincode.trim() : null;

  lineItems.forEach((it) => {
    if (!it.minorCategory && it.category) it.minorCategory = it.category;
    if (!it.targetDate && docDate) it.targetDate = docDate;
    if (!it.deliveryLocation && docLocation) it.deliveryLocation = docLocation;
    if (!it.deliveryCity && docCity) it.deliveryCity = docCity;
    if (!it.deliveryState && docState) it.deliveryState = docState;
    if (!it.deliveryPincode && docPincode) it.deliveryPincode = docPincode;
  });

  return {
    status: EXTRACTION_STATUS.SUCCESS,
    lineItems,
    model: meta.model,
    extractionMethod: meta.extractionMethod,
    durationMs: meta.durationMs,
    documentTitle: typeof safeParsed.documentTitle === 'string' && safeParsed.documentTitle.trim() ? safeParsed.documentTitle.trim() : null,
    category: resolvedMajor,
    majorCategory: resolvedMajor,
    minorCategory: resolvedMinor,
    deliveryDate: docDate,
    deliveryLocation: docLocation,
    deliveryCity: docCity,
    deliveryState: docState,
    deliveryPincode: docPincode,
    estimatedBudget: normalizeAmount(safeParsed.estimatedBudget),
    currency: resolveExplicitCurrency(safeParsed.currency)
      || detectCurrencyFromText(meta?.sourceText || '')
      || DEFAULT_CURRENCY,
    paymentTerms: normalizeOptionalText(safeParsed.paymentTerms),
    termsAndConditions: normalizeOptionalText(safeParsed.termsAndConditions),
    remarks: normalizeOptionalText(safeParsed.remarks),
    otherInformation: normalizeOtherInformation(safeParsed.otherInformation),
    requirementImageNames: Array.isArray(safeParsed.requirementImageNames)
      ? safeParsed.requirementImageNames.map((n) => String(n || '').trim()).filter(Boolean)
      : [],
    error: null,
  };
}

/** Merge deterministic spreadsheet cover metadata with lightweight Gemini metadata output. */
function mergeSpreadsheetMetadata(detMeta, aiMeta) {
  const ai = aiMeta || {};
  const str = (val, fallback) => (typeof val === 'string' && val.trim() ? val.trim() : fallback || null);
  return {
    documentTitle: str(ai.documentTitle, detMeta.documentTitle),
    category: ai.category || null,
    majorCategory: ai.majorCategory || null,
    minorCategory: ai.minorCategory || null,
    deliveryDate: str(ai.deliveryDate, detMeta.deliveryDate),
    deliveryLocation: str(ai.deliveryLocation, detMeta.deliveryLocation),
    deliveryCity: str(ai.deliveryCity, detMeta.deliveryCity),
    deliveryState: str(ai.deliveryState, detMeta.deliveryState),
    deliveryPincode: str(ai.deliveryPincode, detMeta.deliveryPincode),
    estimatedBudget: normalizeAmount(ai.estimatedBudget) ?? detMeta.estimatedBudget ?? null,
    currency: resolveExplicitCurrency(ai.currency) || detMeta.currency || null,
    paymentTerms: normalizeOptionalText(ai.paymentTerms) ?? normalizeOptionalText(detMeta.paymentTerms),
    termsAndConditions: normalizeOptionalText(ai.termsAndConditions) ?? normalizeOptionalText(detMeta.termsAndConditions),
    remarks: normalizeOptionalText(ai.remarks) ?? normalizeOptionalText(detMeta.remarks),
    otherInformation: normalizeOtherInformation(ai.otherInformation) ?? normalizeOtherInformation(detMeta.otherInformation),
    requirementImageNames: [],
  };
}

/** Resolve spreadsheet extraction mode dynamically so CF Worker bindings and env overrides take effect cleanly. */
function resolveSpreadsheetExtractionMode() {
  const raw =
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.SPREADSHEET_EXTRACTION_MODE) ||
    (typeof process !== 'undefined' && process.env && process.env.SPREADSHEET_EXTRACTION_MODE) ||
    SPREADSHEET_EXTRACTION_CONFIG.EXTRACTION_MODE ||
    'full_ai';
  const mode = String(raw).trim().toLowerCase();
  return mode === 'full_ai' || mode === 'deterministic' || mode === 'hybrid' ? mode : 'full_ai';
}

/** Resolve maximum total rows allowed for Full AI spreadsheet extraction in hybrid mode. */
function resolveSpreadsheetFullAiMaxRows() {
  const raw =
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.SPREADSHEET_FULL_AI_MAX_ROWS) ||
    (typeof process !== 'undefined' && process.env && process.env.SPREADSHEET_FULL_AI_MAX_ROWS) ||
    SPREADSHEET_EXTRACTION_CONFIG.FULL_AI_MAX_ROWS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 200;
}

/**
 * Full AI spreadsheet extraction using header-repeating chunks so continuation
 * chunks never lose column alignment or parent item context.
 */
async function runFullAiSpreadsheetExtraction({
  det,
  fileName,
  startedAt,
  deadline,
  extractionTier = 'extraction',
  perModelTimeoutMs = null,
  allowMissingQuantity = false,
}) {
  const chunks = spreadsheetExtractionService.splitSpreadsheetIntoChunks(
    det.sheets,
    SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_CHARS,
    SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_LINES
  );
  if (chunks.length === 0) return null;

  const safeFileName = sanitizeTextForModel(fileName || '').text || undefined;
  const specs = chunks.map((chunk, idx) => {
    const label = chunks.length > 1 ? `PART ${idx + 1} OF ${chunks.length} (${chunk.sheetName})` : undefined;
    const sanitizedChunk = sanitizeTextForModel(chunk.text, GEMINI_CONFIG.MAX_DOCUMENT_TEXT_CHARS).text;
    const docText = label ? `[${label}]\n${sanitizedChunk}` : sanitizedChunk;
    return {
      tag: chunks.length > 1 ? `spreadsheet chunk ${idx + 1}/${chunks.length}` : 'spreadsheet',
      body: buildRequestBody({
        documentText: docText,
        fileName: safeFileName,
        pageRangeLabel: label,
        allowMissingQuantity,
      }),
    };
  });

  const { succeeded } = await runExtractionBatchPool(specs, {
    concurrency: SPREADSHEET_EXTRACTION_CONFIG.CHUNK_CONCURRENCY,
    deadline,
    label: 'Spreadsheet Full AI',
    tier: extractionTier,
    perModelTimeoutMs,
  });

  const mergedItems = succeeded.flatMap((c) => c.items);
  const mergedAiMeta = mergeBatchMetadata(succeeded);
  if (mergedItems.length === 0) return { result: null, aiMeta: mergedAiMeta };

  // Safety guard against lazy LLM truncation on medium BOQs (e.g. returning 10 items out of 100).
  if (
    det.confidence >= SPREADSHEET_EXTRACTION_CONFIG.CONFIDENCE_THRESHOLD &&
    det.items.length >= 20 &&
    mergedItems.length < Math.ceil(det.items.length * 0.5)
  ) {
    logger.warn(
      `[GEMINI] Full AI spreadsheet extraction returned ${mergedItems.length} items vs ${det.items.length} deterministic items; falling back to deterministic rows to prevent truncation`,
      { fileName, aiItemCount: mergedItems.length, deterministicItemCount: det.items.length },
      'GEMINI'
    );
    return { result: null, aiMeta: mergedAiMeta };
  }

  const mergedMeta = mergeSpreadsheetMetadata(det.metadata, mergedAiMeta);
  return {
    result: finalizeExtractionResponse(mergedMeta, mergedItems, {
      model: succeeded[0].model,
      extractionMethod: chunks.length > 1 ? 'gemini_spreadsheet_chunked' : 'gemini_spreadsheet',
      durationMs: Date.now() - startedAt,
      fallbackDeliveryDate: det.metadata.deliveryDate,
      sourceText: det.sheets.map((s) => s.rows.slice(0, 20).map((r) => r.join(' ')).join('\n')).join('\n'),
    }),
    aiMeta: mergedAiMeta,
  };
}

/**
 * Size-tiered hybrid extraction pipeline for spreadsheets (and legacy deterministic
 * mode when `modeOverride === 'deterministic'` is supplied for digital PDF tables):
 * - hybrid (default): Full AI (header-repeating chunks) for <= FULL_AI_MAX_ROWS,
 *   Always-AI 20-row Schema-Mapper above that threshold, with deterministic fallback.
 * - full_ai: always Full AI with deterministic fallback.
 * - deterministic: regex-first deterministic + tiny metadata call (or 20-row schema map if low confidence).
 */
async function tryHybridSpreadsheetExtraction({
  spreadsheetData,
  fileName,
  startedAt,
  deadline,
  preParsed,
  deterministicMethod = 'deterministic_spreadsheet',
  schemaMappedMethod = 'ai_schema_mapped_spreadsheet',
  metadataTier = 'fast',
  modeOverride = null,
}) {
  const hasStructuredPayload = Boolean(
    spreadsheetData && Array.isArray(spreadsheetData.sheets) && spreadsheetData.sheets.length > 0
  );
  const det = preParsed;
  const effectiveMode = modeOverride || resolveSpreadsheetExtractionMode();
  const fullAiMaxRows = resolveSpreadsheetFullAiMaxRows();
  const totalRows = det.sheets.reduce((sum, s) => sum + (Array.isArray(s.rows) ? s.rows.length : 0), 0);
  const isEmailTier = metadataTier === 'email';
  const extractionTier = isEmailTier ? 'email' : 'extraction';
  const fastTimeoutBase = isEmailTier
    ? (GEMINI_CONFIG.EMAIL_PER_MODEL_TIMEOUT_MS || 180000)
    : (GEMINI_CONFIG.FAST_TASK_TIMEOUT_MS || 12000);
  const remainingBudgetMs = deadline !== null ? Math.max(1000, deadline - Date.now()) : undefined;
  const metaTimeout = remainingBudgetMs ? Math.min(fastTimeoutBase, remainingBudgetMs) : fastTimeoutBase;
  const catBlock = categoryPromptBlock();
  const sampleSourceText = det.sheets.map((s) => s.rows.slice(0, 20).map((r) => r.join(' ')).join('\n')).join('\n');

  const runDeterministicWithMetadata = async () => {
    logger.info(
      `[GEMINI] High-confidence deterministic spreadsheet extraction (${det.items.length} items, confidence=${det.confidence}); running lightweight metadata pass`,
      { fileName, itemCount: det.items.length, confidence: det.confidence, tablesDetected: det.tablesDetected },
      'GEMINI'
    );

    const metaPrompt = spreadsheetExtractionService.buildSpreadsheetMetadataPrompt(
      det.items,
      det.metadata.coverLines,
      fileName,
      det.sheets.map((s) => s.name),
      ''
    );

    const aiMetaRes = await generateJson({
      prompt: metaPrompt,
      systemInstruction: catBlock ? `You classify procurement RFQs strictly using the CATEGORY LIST.${catBlock}` : undefined,
      responseSchema: spreadsheetExtractionService.SPREADSHEET_METADATA_RESPONSE_SCHEMA,
      tier: metadataTier,
      label: 'spreadsheet-metadata',
      budgetMs: remainingBudgetMs,
      perModelTimeoutMs: metaTimeout,
    });

    const isAiOk = aiMetaRes.status === EXTRACTION_STATUS.SUCCESS;
    const mergedMeta = mergeSpreadsheetMetadata(det.metadata, isAiOk ? aiMetaRes.data : null);

    return finalizeExtractionResponse(mergedMeta, det.items, {
      model: isAiOk ? aiMetaRes.model : 'deterministic-spreadsheet',
      extractionMethod: isAiOk ? deterministicMethod : `${deterministicMethod}_fallback`,
      durationMs: Date.now() - startedAt,
      fallbackDeliveryDate: det.metadata.deliveryDate,
      sourceText: sampleSourceText,
    });
  };

  const buildDeterministicFallbackResult = (aiMeta = null) =>
    finalizeExtractionResponse(mergeSpreadsheetMetadata(det.metadata, aiMeta), det.items, {
      model: 'deterministic-spreadsheet',
      extractionMethod: `${deterministicMethod}_fallback`,
      durationMs: Date.now() - startedAt,
      fallbackDeliveryDate: det.metadata.deliveryDate,
      sourceText: sampleSourceText,
    });

  const runSchemaMapper = async (reason) => {
    logger.info(
      `[GEMINI] ${reason}; invoking 20-row AI Schema-Mapper`,
      { fileName, sheetsCount: det.sheets.length, totalRows, confidence: det.confidence, mode: effectiveMode },
      'GEMINI'
    );

    const schemaPrompt = spreadsheetExtractionService.buildSchemaMapPrompt(det.sheets, fileName, '');
    const schemaRes = await generateJson({
      prompt: schemaPrompt,
      systemInstruction: catBlock ? `You map spreadsheet BOQ columns and classify RFQs strictly using the CATEGORY LIST.${catBlock}` : undefined,
      responseSchema: spreadsheetExtractionService.SPREADSHEET_SCHEMA_MAP_RESPONSE_SCHEMA,
      tier: metadataTier,
      label: 'spreadsheet-schema-map',
      budgetMs: remainingBudgetMs,
      perModelTimeoutMs: metaTimeout,
    });

    if (schemaRes.status === EXTRACTION_STATUS.SUCCESS && schemaRes.data) {
      const mergedMeta = mergeSpreadsheetMetadata(det.metadata, schemaRes.data);
      const mappedItems = spreadsheetExtractionService.applyAiSchemaMapToSheets(
        det.sheets,
        schemaRes.data,
        mergedMeta.deliveryDate || ''
      );
      if (mappedItems.length > 0) {
        return finalizeExtractionResponse(mergedMeta, mappedItems, {
          model: schemaRes.model,
          extractionMethod: schemaMappedMethod,
          durationMs: Date.now() - startedAt,
          fallbackDeliveryDate: mergedMeta.deliveryDate,
          sourceText: sampleSourceText,
        });
      }
    }
    return null;
  };

  // Explicit deterministic mode (and digital PDF table fast-path): regex-first + tiny metadata call.
  if (effectiveMode === 'deterministic') {
    if (det.confidence >= SPREADSHEET_EXTRACTION_CONFIG.CONFIDENCE_THRESHOLD && det.items.length > 0) {
      return runDeterministicWithMetadata();
    }
    if (hasStructuredPayload) {
      return runSchemaMapper(`Low deterministic spreadsheet confidence (${det.confidence})`);
    }
    return null;
  }

  // Size-tiered hybrid (<= FULL_AI_MAX_ROWS) or forced full_ai mode: Full AI with header-repeating chunks.
  if (effectiveMode === 'full_ai' || totalRows <= fullAiMaxRows) {
    logger.info(
      `[GEMINI] Running Full AI spreadsheet extraction (${totalRows} rows across ${det.sheets.length} sheet(s), mode=${effectiveMode}, maxRows=${fullAiMaxRows})`,
      { fileName, totalRows, sheetsCount: det.sheets.length, mode: effectiveMode, fullAiMaxRows },
      'GEMINI'
    );
    const fullAiOutcome = await runFullAiSpreadsheetExtraction({
      det,
      fileName,
      startedAt,
      deadline,
      extractionTier,
      allowMissingQuantity: isEmailTier,
    });
    if (fullAiOutcome && fullAiOutcome.result) return fullAiOutcome.result;

    logger.warn(
      `[GEMINI] Full AI spreadsheet extraction did not produce complete items for "${fileName || 'spreadsheet'}"; attempting fallback`,
      { fileName, totalRows, confidence: det.confidence, deterministicItems: det.items.length },
      'GEMINI'
    );
    if (det.confidence >= SPREADSHEET_EXTRACTION_CONFIG.CONFIDENCE_THRESHOLD && det.items.length > 0) {
      return buildDeterministicFallbackResult(fullAiOutcome ? fullAiOutcome.aiMeta : null);
    }
    return null;
  }

  // Large spreadsheets (> FULL_AI_MAX_ROWS) in hybrid mode: Always-AI 20-row Schema-Mapper first.
  if (hasStructuredPayload) {
    const mappedRes = await runSchemaMapper(`Large spreadsheet (${totalRows} rows > ${fullAiMaxRows})`);
    if (mappedRes) return mappedRes;
  }
  if (det.confidence >= SPREADSHEET_EXTRACTION_CONFIG.CONFIDENCE_THRESHOLD && det.items.length > 0) {
    return buildDeterministicFallbackResult();
  }
  return null;
}

/**
 * Merge document-level metadata across ordered batch responses, preferring
 * the earliest batch (e.g. cover page / page 1) that populated each field.
 */
function mergeBatchMetadata(batchResults = []) {
  const merged = {};
  const fields = [
    'documentTitle',
    'category',
    'majorCategory',
    'minorCategory',
    'deliveryDate',
    'deliveryLocation',
    'deliveryCity',
    'deliveryState',
    'deliveryPincode',
    'estimatedBudget',
    'currency',
  ];
  for (const res of batchResults) {
    const parsed = res && res.parsed;
    if (!parsed || typeof parsed !== 'object') continue;
    for (const f of fields) {
      if (merged[f] === undefined && parsed[f] !== undefined && parsed[f] !== null && parsed[f] !== '') {
        merged[f] = parsed[f];
      }
    }
  }
  return merged;
}

/**
 * Execute a list of extraction request bodies in bounded parallel across the
 * full extraction model fallback chain. Advances `activeModelIndex` when a
 * primary model is overloaded so subsequent waves hit the healthy model directly.
 */
async function runExtractionBatchPool(
  requestSpecs,
  { concurrency, deadline, label = 'batch', tier = 'extraction', perModelTimeoutMs = null }
) {
  const outputs = new Array(requestSpecs.length).fill(null);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency || 1), requestSpecs.length);
  const chain = resolveModelChain(tier);
  const configuredTimeout = resolveTierPerModelTimeout(tier);
  const perModelTimeout =
    Number.isFinite(Number(perModelTimeoutMs)) && Number(perModelTimeoutMs) > 0
      ? (configuredTimeout > 0 ? Math.min(configuredTimeout, Number(perModelTimeoutMs)) : Number(perModelTimeoutMs))
      : configuredTimeout;
  let poolModelIndex = getTierModelIndex(tier) % chain.length;

  const executeOne = async (spec) => {
    const startIdx = poolModelIndex % chain.length;
    for (let a = 0; a < chain.length; a++) {
      if (deadline !== null && deadline - Date.now() <= getMinimumAttemptMs()) {
        break;
      }
      const modelIdx = (startIdx + a) % chain.length;
      const model = chain[modelIdx];
      try {
        const parsed = await callModel(model, spec.body, perModelTimeout, deadline, getNextRoundRobinKeyIndex(), tier);
        poolModelIndex = modelIdx;
        setTierModelIndex(tier, modelIdx);
        return { parsed, items: toRawLineItems(parsed), model };
      } catch (err) {
        const errMsg = err?.message || String(err);
        if (/503|overloaded|unavailable|429|quota|resource_exhausted/i.test(errMsg) && poolModelIndex === modelIdx) {
          poolModelIndex = (modelIdx + 1) % chain.length;
          if (getTierModelIndex(tier) === modelIdx) {
            setTierModelIndex(tier, poolModelIndex, true);
          }
        }
        logger.warn(
          `[GEMINI] ${label} ${spec.tag} failed on ${model}; trying fallback`,
          { tag: spec.tag, model, error: errMsg },
          'GEMINI'
        );
      }
    }
    return null;
  };

  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < requestSpecs.length) {
      const idx = nextIdx;
      nextIdx += 1;
      let result = await executeOne(requestSpecs[idx]);
      if (!result && (deadline === null || deadline - Date.now() > getMinimumAttemptMs())) {
        result = await executeOne(requestSpecs[idx]);
      }
      outputs[idx] = result;
    }
  });
  await Promise.all(workers);

  const succeeded = outputs.filter(Boolean);
  const failedCount = outputs.length - succeeded.length;
  return { outputs, succeeded, failedCount };
}

/**
 * Extract line items from a document.
 *
 * Never throws: every failure mode is reported as a status the caller can act on.
 *
 * @param {Object} input
 * @param {string} [input.documentText] flattened text extracted by the client
 * @param {Object} [input.spreadsheetData] structured 2D workbook payload for fast deterministic extraction
 * @param {string} [input.inlineData] base64 document body for PDFs and images
 * @param {string} [input.mimeType] required when inlineData is supplied
 * @param {string} [input.fileName]
 */
async function extractLineItems(input = {}) {
  const {
    documentText,
    spreadsheetData,
    inlineData,
    mimeType,
    fileName,
    additionalInlineParts = [],
    tier = 'ui',
  } = input;
  const isEmailTier = tier === 'email';
  const extractionTier = isEmailTier ? 'email' : 'extraction';
  const metadataTier = isEmailTier ? 'email' : 'fast';
  const batchTimeoutMs = isEmailTier
    ? GEMINI_CONFIG.EMAIL_PER_MODEL_TIMEOUT_MS
    : SPREADSHEET_EXTRACTION_CONFIG.PDF_BATCH_MODEL_TIMEOUT_MS;
  const startedAt = Date.now();
  checkDailyModelReset();

  const base = {
    lineItems: [],
    model: null,
    extractionMethod: null,
    durationMs: 0,
    documentTitle: null,
    category: null,
    deliveryDate: null,
    estimatedBudget: null,
    currency: DEFAULT_CURRENCY,
    requirementImageNames: [],
    error: null,
  };

  const keys = resolveApiKeys();
  const trimmedText = typeof documentText === 'string' ? documentText.trim() : '';
  const hasStructuredSpreadsheet = Boolean(
    spreadsheetData && Array.isArray(spreadsheetData.sheets) && spreadsheetData.sheets.length > 0
  );
  const validAdditionalParts = Array.isArray(additionalInlineParts)
    ? additionalInlineParts.filter(
      (p) => p && p.inlineData && p.mimeType && GEMINI_INLINE_MIME_TYPES.includes(p.mimeType)
    )
    : [];
  const hasInline = Boolean(inlineData) || validAdditionalParts.length > 0;
  const approxBytes = (inlineData ? Math.floor((inlineData.length * 3) / 4) : 0) +
    validAdditionalParts.reduce((sum, p) => sum + Math.floor((String(p.inlineData).length * 3) / 4), 0);

  logger.info(
    `[GEMINI] Initiating line items extraction for "${fileName || 'unnamed document'}"`,
    {
      fileName: fileName || null,
      mimeType: mimeType || null,
      hasDocumentText: Boolean(trimmedText),
      hasSpreadsheetData: hasStructuredSpreadsheet,
      documentTextChars: trimmedText.length,
      hasInlineData: hasInline,
      approxBytes,
      configuredKeysCount: keys.length,
      activeModelIndex,
      primaryModel: GEMINI_CONFIG.PRIMARY_MODEL,
      budgetMs: GEMINI_CONFIG.TOTAL_BUDGET_MS,
    },
    'GEMINI'
  );

  if (!isConfigured()) {
    logger.warn('Gemini extraction skipped: GEMINI_API_KEY is not set', { configuredKeysCount: keys.length }, 'GEMINI');
    return { ...base, status: EXTRACTION_STATUS.NOT_CONFIGURED, durationMs: Date.now() - startedAt };
  }

  if (!trimmedText && !hasInline && !hasStructuredSpreadsheet) {
    logger.warn(
      `[GEMINI] Extraction aborted: Document contains no readable text or inline data ("${fileName || 'unnamed'}")`,
      { fileName },
      'GEMINI'
    );
    return { ...base, status: EXTRACTION_STATUS.NO_CONTENT, durationMs: Date.now() - startedAt };
  }

  const isBudgetDisabled = GEMINI_CONFIG.DISABLE_TIMEOUT || process.env.GEMINI_DISABLE_TIMEOUT === 'true';
  const configuredTotalBudget = GEMINI_CONFIG.TOTAL_BUDGET_MS !== undefined ? GEMINI_CONFIG.TOTAL_BUDGET_MS : 900000;
  const tierBudget = isEmailTier ? GEMINI_CONFIG.EMAIL_EXTRACTION_BUDGET_MS : GEMINI_CONFIG.EXTRACTION_BUDGET_MS;
  const extractionCap =
    Number.isFinite(tierBudget) && tierBudget > 0
      ? Math.min(configuredTotalBudget, tierBudget)
      : configuredTotalBudget;
  const deadline = isBudgetDisabled ? null : Date.now() + extractionCap;

  if (inlineData) {
    if (!mimeType || !GEMINI_INLINE_MIME_TYPES.includes(mimeType)) {
      logger.warn(
        `[GEMINI] Extraction aborted: Unsupported mimeType "${mimeType}" for inline binary extraction`,
        { fileName, mimeType, supportedTypes: GEMINI_INLINE_MIME_TYPES },
        'GEMINI'
      );
      return { ...base, status: EXTRACTION_STATUS.UNSUPPORTED_TYPE, durationMs: Date.now() - startedAt };
    }
    if (approxBytes > GEMINI_CONFIG.MAX_DOCUMENT_BYTES) {
      logger.warn(
        `[GEMINI] Extraction aborted: Document size (${approxBytes} bytes) exceeds maximum cap (${GEMINI_CONFIG.MAX_DOCUMENT_BYTES} bytes)`,
        { fileName, approxBytes, maxBytes: GEMINI_CONFIG.MAX_DOCUMENT_BYTES },
        'GEMINI'
      );
      return { ...base, status: EXTRACTION_STATUS.DOCUMENT_TOO_LARGE, durationMs: Date.now() - startedAt };
    }
  }

  // Loaded before any prompt is built so the category list is current.
  await ensureTaxonomyLoaded();

  // Fast hybrid path for Excel / CSV / TSV spreadsheets — skips row-by-row LLM generation.
  // Run deterministic parsing synchronously so non-spreadsheet / headerless inputs incur
  // zero extra microtasks before dispatching to the primary extraction chain.
  if (!hasInline && (hasStructuredSpreadsheet || (trimmedText && (trimmedText.includes('SHEET:') || trimmedText.includes('|'))))) {
    const det = spreadsheetExtractionService.parseSpreadsheetDeterministically({
      spreadsheetData,
      documentText: trimmedText,
    });
    const shouldUseHybrid =
      det.sheets.length > 0 &&
      (hasStructuredSpreadsheet ||
        (det.confidence >= SPREADSHEET_EXTRACTION_CONFIG.CONFIDENCE_THRESHOLD && det.items.length > 0));
    if (shouldUseHybrid) {
      const hybridResult = await tryHybridSpreadsheetExtraction({
        spreadsheetData,
        documentText: trimmedText,
        fileName,
        startedAt,
        deadline,
        preParsed: det,
        metadataTier,
      });
      if (hybridResult) {
        return hybridResult;
      }
    }
  }

  // Oversized text is sanitized cleanly; if structured spreadsheet fell through with no text, serialize it.
  const effectiveText =
    trimmedText ||
    (hasStructuredSpreadsheet
      ? spreadsheetData.sheets.map((s) => `SHEET: ${s.name}\n${(s.rows || []).map((r) => r.join(' | ')).join('\n')}`).join('\n\n')
      : '');
  const sanitizedDocument = sanitizeTextForModel(effectiveText, GEMINI_CONFIG.MAX_DOCUMENT_TEXT_CHARS);
  const safeFileName = sanitizeTextForModel(fileName || '').text || undefined;

  // PDF fast-track & multi-page batching pipeline:
  // 1) Digital PDFs: reconstruct (x, y) column-aligned tables via unpdf -> if high-confidence
  //    tabular, extract 100% of items locally in ~200ms + 1 tiny metadata call (~2s total!).
  //    If digital non-tabular multi-page text, run bounded-parallel 50-line text chunks.
  // 2) Scanned / image-heavy multi-page PDFs (> 4 pages): split into 4-page sub-PDFs via
  //    pdf-lib and run bounded-parallel multimodal extraction (no page-1 lazy-stopping!).
  // Guard with synchronous signature check so non-PDF/mock inputs incur zero extra microtasks.
  if (
    hasInline &&
    mimeType === 'application/pdf' &&
    !sanitizedDocument.text &&
    validAdditionalParts.length === 0 &&
    pdfBatchService.hasPdfSignature(pdfBatchService.toPdfBytes(inlineData))
  ) {
    const pdfContent = await pdfBatchService.extractPdfStructuredContent(inlineData);
    if (pdfContent.isDigitalText && pdfContent.rows.length > 0) {
      const pdfSheetPayload = { sheets: [{ name: 'PDF', rows: pdfContent.rows }] };
      const det = spreadsheetExtractionService.parseSpreadsheetDeterministically({
        spreadsheetData: pdfSheetPayload,
      });
      const multiColRows = pdfContent.rows.filter((r) => Array.isArray(r) && r.length >= 3);
      const colCounts = multiColRows.map((r) => r.length);
      const maxCols = colCounts.length > 0 ? Math.max(...colCounts) : 0;
      const consistentColRows = colCounts.filter((len) => len >= maxCols - 1).length;
      const isConsistentTable = multiColRows.length >= 5 && consistentColRows / multiColRows.length >= 0.8;
      const looksTabular =
        isConsistentTable && det.confidence >= SPREADSHEET_EXTRACTION_CONFIG.CONFIDENCE_THRESHOLD && det.items.length > 0;
      const looksAmbiguousTable =
        !looksTabular && isConsistentTable && pdfContent.rows.length >= 5 && multiColRows.length / pdfContent.rows.length >= 0.45;

      if (looksTabular || looksAmbiguousTable) {
        const hybridPdfResult = await tryHybridSpreadsheetExtraction({
          spreadsheetData: pdfSheetPayload,
          fileName,
          startedAt,
          deadline,
          preParsed: det,
          deterministicMethod: 'deterministic_pdf_table',
          schemaMappedMethod: 'ai_schema_mapped_pdf',
          metadataTier,
          modeOverride: 'deterministic',
        });
        if (hybridPdfResult) {
          return hybridPdfResult;
        }
      }

      // Long non-tabular digital PDF: chunk clean text cleanly into 50-line batches
      // rather than burning vision tokens or hitting single-turn lazy-stopping.
      if (pdfContent.text.length >= 1500 || pdfContent.pageCount > SPREADSHEET_EXTRACTION_CONFIG.PDF_PAGES_PER_BATCH) {
        const pdfTextChunks = splitTextIntoChunks(
          sanitizeTextForModel(pdfContent.text, GEMINI_CONFIG.MAX_DOCUMENT_TEXT_CHARS).text,
          SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_CHARS,
          SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_LINES
        );
        if (pdfTextChunks.length > 1) {
          const textSpecs = pdfTextChunks.map((chunkText, idx) => ({
            tag: `pdf-text ${idx + 1}/${pdfTextChunks.length}`,
            body: buildRequestBody({
              documentText: `[PART ${idx + 1} OF ${pdfTextChunks.length}]\n${chunkText}`,
              fileName: safeFileName,
              pageRangeLabel: `PART ${idx + 1} OF ${pdfTextChunks.length}`,
            }),
          }));
          const { succeeded } = await runExtractionBatchPool(textSpecs, {
            concurrency: SPREADSHEET_EXTRACTION_CONFIG.CHUNK_CONCURRENCY,
            deadline,
            label: 'Digital PDF text chunk',
            tier: metadataTier,
            perModelTimeoutMs: batchTimeoutMs,
          });
          const mergedItems = succeeded.flatMap((c) => c.items);
          if (mergedItems.length > 0) {
            const mergedMeta = mergeBatchMetadata(succeeded);
            return finalizeExtractionResponse(mergedMeta, mergedItems, {
              model: succeeded[0].model,
              extractionMethod: 'gemini_pdf_text_chunked',
              durationMs: Date.now() - startedAt,
            });
          }
        }
      }
    }

    const split = await pdfBatchService.splitPdfIntoPageBatches(inlineData, {
      pagesPerBatch: SPREADSHEET_EXTRACTION_CONFIG.PDF_PAGES_PER_BATCH,
      maxBatches: SPREADSHEET_EXTRACTION_CONFIG.PDF_MAX_BATCHES,
    });
    if (split.isMultiPage && split.batches.length > 1) {
      const batchSpecs = split.batches.map((b) => ({
        tag: `pages ${b.startPage}-${b.endPage}/${b.totalPages}`,
        body: buildRequestBody({
          inlineData: b.base64,
          mimeType: 'application/pdf',
          fileName: safeFileName,
          pageRangeLabel: `PAGES ${b.startPage} TO ${b.endPage} OF ${b.totalPages}`,
        }),
      }));

      const { succeeded, failedCount } = await runExtractionBatchPool(batchSpecs, {
        concurrency: SPREADSHEET_EXTRACTION_CONFIG.PDF_BATCH_CONCURRENCY,
        deadline,
        label: 'PDF batch',
        tier: extractionTier,
        perModelTimeoutMs: batchTimeoutMs,
      });

      const mergedItems = succeeded.flatMap((b) => b.items);
      logger.info(
        `[GEMINI] Completed multi-page PDF batch extraction for "${fileName || 'document'}": ${mergedItems.length} items across ${succeeded.length}/${batchSpecs.length} batches`,
        {
          fileName: fileName || null,
          pageCount: split.pageCount,
          batchCount: batchSpecs.length,
          succeededBatches: succeeded.length,
          failedBatches: failedCount,
          itemCount: mergedItems.length,
          durationMs: Date.now() - startedAt,
        },
        'GEMINI'
      );

      if (mergedItems.length > 0) {
        const mergedMeta = mergeBatchMetadata(succeeded);
        return finalizeExtractionResponse(mergedMeta, mergedItems, {
          model: succeeded[0].model,
          extractionMethod: 'gemini_pdf_batched',
          durationMs: Date.now() - startedAt,
        });
      }
      if (succeeded.length === batchSpecs.length) {
        return {
          ...base,
          status: EXTRACTION_STATUS.NO_ITEMS_FOUND,
          model: succeeded[0].model,
          extractionMethod: 'gemini_pdf_batched',
          durationMs: Date.now() - startedAt,
        };
      }
    }
  }

  // Bounded-parallel chunking for large unstructured text/Word documents (> 6k chars or > 50 lines).
  const textLineCount = sanitizedDocument.text ? sanitizedDocument.text.split('\n').length : 0;
  if (
    !hasInline &&
    (sanitizedDocument.text.length > SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_THRESHOLD_CHARS ||
      textLineCount > (SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_LINES || 50))
  ) {
    const chunks = splitTextIntoChunks(
      sanitizedDocument.text,
      SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_CHARS,
      SPREADSHEET_EXTRACTION_CONFIG.CHUNK_TEXT_MAX_LINES
    );
    if (chunks.length > 1) {
      logger.info(
        `[GEMINI] Chunking large unstructured document "${fileName || 'document'}" into ${chunks.length} bounded-parallel chunks`,
        { fileName, totalChars: sanitizedDocument.text.length, totalLines: textLineCount, chunksCount: chunks.length },
        'GEMINI'
      );

      const chunkSpecs = chunks.map((chunkText, idx) => ({
        tag: `chunk ${idx + 1}/${chunks.length}`,
        body: buildRequestBody({
          documentText: `[PART ${idx + 1} OF ${chunks.length}]\n${chunkText}`,
          fileName: safeFileName,
          allowMissingQuantity: isEmailTier,
        }),
      }));

      const { succeeded } = await runExtractionBatchPool(chunkSpecs, {
        concurrency: SPREADSHEET_EXTRACTION_CONFIG.CHUNK_CONCURRENCY,
        deadline,
        label: 'Text chunk',
        tier: extractionTier,
      });

      const mergedItems = succeeded.flatMap((c) => c.items);
      if (mergedItems.length > 0) {
        const mergedMeta = mergeBatchMetadata(succeeded);
        return finalizeExtractionResponse(mergedMeta, mergedItems, {
          model: succeeded[0].model,
          extractionMethod: 'gemini_chunked',
          durationMs: Date.now() - startedAt,
          sourceText: sanitizedDocument.text,
        });
      }
    }
  }

  const requestBody = buildRequestBody({
    documentText: sanitizedDocument.text,
    inlineData,
    mimeType,
    fileName: safeFileName,
    additionalInlineParts: validAdditionalParts,
    allowMissingQuantity: isEmailTier,
  });
  // Sizes only, never content. Logged with a failure so the cause can be read from the logs.
  const requestDiagnostics = {
    approxRequestBytes: Buffer.byteLength(sanitizedDocument.text, 'utf8') + (inlineData ? String(inlineData).length : 0),
    documentTextChars: sanitizedDocument.text.length,
    inlineDataBytes: approxBytes,
    controlCharactersRemoved: sanitizedDocument.controlCharactersRemoved,
    loneSurrogatesReplaced: sanitizedDocument.loneSurrogatesReplaced,
  };

  const failures = [];
  const chain = resolveModelChain(extractionTier);
  const startModelIndex = getTierModelIndex(extractionTier) % chain.length;
  const requestKeyIndex = getNextRoundRobinKeyIndex();
  const perModelTimeout = resolveTierPerModelTimeout(extractionTier);

  logger.info(
    `[GEMINI] Starting model fallback chain execution (tier: ${extractionTier}, active model: ${chain[startModelIndex]}, round-robin key index: ${requestKeyIndex + 1}/${keys.length})`,
    {
      tier: extractionTier,
      modelsInChain: chain,
      startModelIndex,
      startingModel: chain[startModelIndex],
      requestKeyIndex: requestKeyIndex + 1,
      totalKeys: keys.length,
      perModelTimeoutMs: perModelTimeout,
      totalBudgetMs: GEMINI_CONFIG.TOTAL_BUDGET_MS,
    },
    'GEMINI'
  );

  let modelsAttempted = 0;
  let consecutiveRejections = 0;
  for (let attempt = 0; attempt < chain.length; attempt++) {
    const modelIdx = (startModelIndex + attempt) % chain.length;
    const model = chain[modelIdx];

    const remainingMs = deadline !== null ? deadline - Date.now() : 999999;
    if (deadline !== null) {
      if (remainingMs <= 0 || remainingMs < getMinimumAttemptMs()) {
        failures.push(`skipped ${model}: shared extraction time budget exhausted`);
        logger.warn(
          `Gemini extraction budget exhausted before trying ${model}`,
          { budgetMs: GEMINI_CONFIG.TOTAL_BUDGET_MS, remainingMs, attempt: attempt + 1, totalModels: chain.length },
          'GEMINI'
        );
        break;
      }
    }

    modelsAttempted += 1;
    logger.info(
      `[GEMINI] Attempting model ${attempt + 1}/${chain.length}: ${model} (remaining budget: ${remainingMs}ms)`,
      { model, attempt: attempt + 1, totalModels: chain.length, remainingMs },
      'GEMINI'
    );

    try {
      const parsed = await callModel(model, requestBody, perModelTimeout, deadline, requestKeyIndex, extractionTier);
      const lineItems = toRawLineItems(parsed);

      if (lineItems.length === 0) {
        logger.info(`Gemini ${model} found no line items in ${fileName || 'document'}`, {}, 'GEMINI');
        return { ...base, status: EXTRACTION_STATUS.NO_ITEMS_FOUND, model, durationMs: Date.now() - startedAt };
      }

      logger.info(
        `Gemini ${model} extracted ${lineItems.length} line items from ${fileName || 'document'}`,
        {
          model,
          fileName: fileName || null,
          itemCount: lineItems.length,
          documentTitle: parsed.documentTitle || null,
          category: parsed.category || null,
          majorCategory: parsed.majorCategory || null,
          minorCategory: parsed.minorCategory || null,
          estimatedBudget: normalizeAmount(parsed.estimatedBudget),
        },
        'GEMINI'
      );

      setTierModelIndex(extractionTier, modelIdx);

      return finalizeExtractionResponse(parsed, lineItems, {
        model,
        extractionMethod: hasInline ? 'gemini_multimodal' : 'gemini_text',
        durationMs: Date.now() - startedAt,
        sourceText: sanitizedDocument.text,
      });
    } catch (err) {
      failures.push(`${model}: ${err.message}`);
      const is503 = /503|overloaded|unavailable/i.test(err.message);
      const is429 = /429|quota|resource_exhausted|rate.?limit/i.test(err.message);
      const isLocation = isLocationUnsupportedError(err.status, err.message);
      if (is503) {
        logger.warn(
          `Gemini model ${model} failed with 503 (overloaded). Failing over to fallback models...`,
          { model, attempt: attempt + 1, totalModels: chain.length, error: err.message },
          'GEMINI'
        );
      } else if (is429) {
        logger.warn(
          `Gemini model ${model} failed with 429 (quota or rate limit reached). Failing over to fallback models...`,
          { model, attempt: attempt + 1, totalModels: chain.length, error: err.message },
          'GEMINI'
        );
      } else if (isLocation) {
        logger.warn(
          `Gemini model ${model} failed with location restriction. Failing over to fallback models...`,
          { model, error: err.message },
          'GEMINI'
        );
      } else {
        logger.warn(`Gemini extraction attempt failed on ${model}`, { model, attempt: attempt + 1, totalModels: chain.length, error: err.message }, 'GEMINI');
      }
      if (isNonRetryableError(err.status, err.message)) {
        consecutiveRejections += 1;
        if (consecutiveRejections >= GEMINI_CONFIG.MAX_CONSECUTIVE_REJECTIONS) {
          logger.warn(
            `Gemini extraction stopping after ${consecutiveRejections} rejected requests in a row: ${err.message}`,
            { model, consecutiveRejections },
            'GEMINI'
          );
          break;
        }
        logger.warn(`Gemini ${model} rejected the request; trying the next model`, { model, error: err.message }, 'GEMINI');
      } else {
        consecutiveRejections = 0;
      }
    }
  }

  if (
    failures.some((f) => /503|429|overloaded|unavailable|quota|resource_exhausted|rate.?limit|user location is not supported|failed_precondition/i.test(f)) &&
    chain.length > 1 &&
    getTierModelIndex(extractionTier) === startModelIndex
  ) {
    const nextIdx = (startModelIndex + 1) % chain.length;
    setTierModelIndex(extractionTier, nextIdx, true);
    logger.info(
      `Primary model encountered 503 overload, 429 rate limit, or location restriction. Setting next active model to index ${nextIdx} (${chain[nextIdx]}) for subsequent requests.`,
      { tier: extractionTier, nextActiveModel: chain[nextIdx], activeModelIndex: nextIdx },
      'GEMINI'
    );
  }

  const failureStatus = resolveExtractionFailureStatus(failures);
  logger.error(
    `[GEMINI] Extraction failed after ${modelsAttempted} of ${chain.length} models in chain for "${fileName || 'document'}" (${failureStatus})`,
    {
      fileName,
      totalModelsInChain: chain.length,
      totalModelsAttempted: modelsAttempted,
      failureCount: failures.length,
      failures,
      resolvedStatus: failureStatus,
      ...requestDiagnostics,
    },
    'GEMINI'
  );

  return {
    ...base,
    status: failureStatus,
    durationMs: Date.now() - startedAt,
    error: failures.join(' | '),
  };
}

/**
 * Run an arbitrary JSON-returning prompt through the same model chain, deadline
 * and timeout handling as extraction.
 *
 * Supports optional `systemInstruction` (for implicit prefix caching),
 * `responseSchema` (for constrained JSON decoding), `tier` (`'extraction' | 'fast'`),
 * and `perModelTimeoutMs`.
 */
async function generateJson(input = {}) {
  const {
    prompt,
    systemInstruction,
    responseSchema,
    inlineParts = [],
    label = 'generation',
    budgetMs,
    tier = 'extraction',
    perModelTimeoutMs,
  } = input;
  checkDailyModelReset();

  const base = { data: null, model: null, error: null };
  const keys = resolveApiKeys();
  const validInlineParts = Array.isArray(inlineParts)
    ? inlineParts
      .filter(
        (part) =>
          part &&
          typeof part.data === 'string' &&
          part.data.trim().length > 0 &&
          typeof part.mimeType === 'string' &&
          GEMINI_INLINE_MIME_TYPES.includes(part.mimeType.toLowerCase())
      )
      .map((part) => ({
        inline_data: {
          mime_type: part.mimeType.toLowerCase(),
          data: part.data,
        },
      }))
    : [];

  if (validInlineParts.length > 0 && Number.isFinite(Number(GEMINI_CONFIG.MAX_DOCUMENT_BYTES)) && Number(GEMINI_CONFIG.MAX_DOCUMENT_BYTES) > 0) {
    let totalInlineBytes = 0;
    for (const part of validInlineParts) {
      totalInlineBytes += Buffer.byteLength(part.inline_data.data, 'base64');
    }
    if (totalInlineBytes > GEMINI_CONFIG.MAX_DOCUMENT_BYTES) {
      logger.warn(
        `[GEMINI] ${label} aborted: inline payload (${totalInlineBytes} bytes) exceeds maximum cap (${GEMINI_CONFIG.MAX_DOCUMENT_BYTES} bytes)`,
        { label, totalInlineBytes, maxBytes: GEMINI_CONFIG.MAX_DOCUMENT_BYTES },
        'GEMINI'
      );
      return {
        ...base,
        status: EXTRACTION_STATUS.DOCUMENT_TOO_LARGE,
        error: `Inline payload exceeds maximum allowed size of ${Math.round(GEMINI_CONFIG.MAX_DOCUMENT_BYTES / (1024 * 1024))} MB.`,
      };
    }
  }

  logger.info(
    `[GEMINI] Initiating generateJson for "${label}"`,
    {
      label,
      tier,
      promptChars: typeof prompt === 'string' ? prompt.length : 0,
      inlinePartsCount: validInlineParts.length,
      configuredKeysCount: keys.length,
      activeModelIndex,
      primaryModel: GEMINI_CONFIG.PRIMARY_MODEL,
    },
    'GEMINI'
  );

  if (!isConfigured()) {
    logger.warn(`Gemini ${label} skipped: GEMINI_API_KEY is not set`, { label, configuredKeysCount: keys.length }, 'GEMINI');
    return { ...base, status: EXTRACTION_STATUS.NOT_CONFIGURED };
  }
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    logger.warn(`[GEMINI] ${label} aborted: prompt is empty or not a string`, { label }, 'GEMINI');
    return { ...base, status: EXTRACTION_STATUS.NO_CONTENT };
  }

  const requestBody = {
    ...(typeof systemInstruction === 'string' && systemInstruction.trim()
      ? { system_instruction: { parts: [{ text: sanitizeTextForModel(systemInstruction).text }] } }
      : {}),
    contents: [
      {
        role: 'user',
        parts: [{ text: sanitizeTextForModel(prompt).text }, ...validInlineParts],
      },
    ],
    generationConfig: {
      temperature: GEMINI_CONFIG.TEMPERATURE,
      response_mime_type: 'application/json',
      ...(responseSchema ? { response_schema: responseSchema } : {}),
    },
  };

  const failures = [];
  const isBudgetDisabled = GEMINI_CONFIG.DISABLE_TIMEOUT || process.env.GEMINI_DISABLE_TIMEOUT === 'true';
  const globalBudgetMs = GEMINI_CONFIG.TOTAL_BUDGET_MS !== undefined ? GEMINI_CONFIG.TOTAL_BUDGET_MS : 900000;
  const requestedBudgetMs = Number(budgetMs);
  const effectiveBudgetMs = Number.isFinite(requestedBudgetMs) && requestedBudgetMs > 0
    ? Math.min(requestedBudgetMs, globalBudgetMs)
    : globalBudgetMs;
  const deadline = isBudgetDisabled ? null : Date.now() + effectiveBudgetMs;

  const isFastTier = tier === 'fast';
  const chain = resolveModelChain(tier);
  const startModelIndex = getTierModelIndex(tier) % chain.length;
  const requestKeyIndex = getNextRoundRobinKeyIndex();
  const effectivePerModelTimeout =
    Number.isFinite(Number(perModelTimeoutMs)) && Number(perModelTimeoutMs) > 0
      ? Number(perModelTimeoutMs)
      : resolveTierPerModelTimeout(tier);

  logger.info(
    `[GEMINI] Starting generateJson model fallback chain for "${label}" (active model: ${chain[startModelIndex]}, key index: ${requestKeyIndex + 1}/${keys.length})`,
    {
      label,
      tier,
      modelsInChain: chain,
      startModelIndex,
      startingModel: chain[startModelIndex],
      requestKeyIndex: requestKeyIndex + 1,
      totalKeys: keys.length,
    },
    'GEMINI'
  );

  let modelsAttempted = 0;
  let consecutiveRejections = 0;
  for (let attempt = 0; attempt < chain.length; attempt++) {
    const modelIdx = (startModelIndex + attempt) % chain.length;
    const model = chain[modelIdx];

    const remainingMs = deadline !== null ? deadline - Date.now() : 999999;
    if (deadline !== null) {
      if (remainingMs <= 0 || remainingMs < getMinimumAttemptMs()) {
        failures.push(`skipped ${model}: time budget exhausted`);
        logger.warn(
          `[GEMINI] ${label} budget exhausted before trying ${model}`,
          { label, model, attempt: attempt + 1, totalModels: chain.length, remainingMs },
          'GEMINI'
        );
        break;
      }
    }

    modelsAttempted += 1;
    logger.info(
      `[GEMINI] Attempting ${label} via model ${attempt + 1}/${chain.length}: ${model} (remaining budget: ${remainingMs}ms)`,
      { label, model, attempt: attempt + 1, totalModels: chain.length, remainingMs },
      'GEMINI'
    );

    try {
      const parsed = await callModel(model, requestBody, effectivePerModelTimeout, deadline, requestKeyIndex, tier);
      logger.info(`Gemini ${model} completed ${label}`, { model, label }, 'GEMINI');
      setTierModelIndex(tier, modelIdx);
      return { status: EXTRACTION_STATUS.SUCCESS, data: parsed, model, error: null };
    } catch (err) {
      failures.push(`${model}: ${err.message}`);
      const is503 = /503|overloaded|unavailable/i.test(err.message);
      const is429 = /429|quota|resource_exhausted|rate.?limit/i.test(err.message);
      const isLocation = isLocationUnsupportedError(err.status, err.message);
      if (is503) {
        logger.warn(
          `Gemini ${label} model ${model} failed with 503 (overloaded). Failing over to fallback models...`,
          { model, label, attempt: attempt + 1, totalModels: chain.length, error: err.message },
          'GEMINI'
        );
      } else if (is429) {
        logger.warn(
          `Gemini ${label} model ${model} failed with 429 (quota or rate limit reached). Failing over to fallback models...`,
          { model, label, attempt: attempt + 1, totalModels: chain.length, error: err.message },
          'GEMINI'
        );
      } else if (isLocation) {
        logger.warn(
          `Gemini ${label} model ${model} failed with location restriction. Failing over to fallback models...`,
          { model, error: err.message },
          'GEMINI'
        );
      } else {
        logger.warn(`Gemini ${label} attempt failed on ${model}`, { model, label, attempt: attempt + 1, totalModels: chain.length, error: err.message }, 'GEMINI');
      }
      if (isNonRetryableError(err.status, err.message)) {
        consecutiveRejections += 1;
        if (consecutiveRejections >= GEMINI_CONFIG.MAX_CONSECUTIVE_REJECTIONS) {
          logger.warn(
            `Gemini ${label} stopping after ${consecutiveRejections} rejected requests in a row: ${err.message}`,
            { label, model, consecutiveRejections },
            'GEMINI'
          );
          break;
        }
        logger.warn(`Gemini ${label} rejected by ${model}; trying the next model`, { label, model, error: err.message }, 'GEMINI');
      } else {
        consecutiveRejections = 0;
      }
    }
  }

  if (
    !isFastTier &&
    failures.some((f) => /503|429|overloaded|unavailable|quota|resource_exhausted|rate.?limit|user location is not supported|failed_precondition/i.test(f)) &&
    chain.length > 1 &&
    getTierModelIndex(tier) === startModelIndex
  ) {
    setTierModelIndex(tier, (startModelIndex + 1) % chain.length, true);
  }

  const failureStatus = resolveExtractionFailureStatus(failures);
  logger.error(
    `[GEMINI] ${label} failed after ${modelsAttempted} of ${chain.length} models (${failureStatus})`,
    {
      label,
      totalModelsInChain: chain.length,
      totalModelsAttempted: modelsAttempted,
      failureCount: failures.length,
      failures,
      resolvedStatus: failureStatus,
    },
    'GEMINI'
  );

  return { ...base, status: failureStatus, error: failures.join(' | ') };
}

function cleanEmailText(text = '') {
  return String(text || '')
    .replace(/\u00e2\u201a\u00b9/g, '₹') // mojibake â‚¹
    .replace(/&#8377;|&amp;#8377;|&#x20b9;|&amp;#x20b9;|&rupee;/gi, '₹')
    .replace(/&nbsp;|&amp;nbsp;|\u00a0/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}


/** Messages for quotation extraction results that carry no usable figures. */
const QUOTATION_EXTRACTION_MESSAGES = Object.freeze({
  NOT_CONFIGURED: 'Quotation extraction did not run: the AI extraction key is not configured.',
  AI_FAILED: 'Quotation extraction failed: the AI service did not return a usable result.',
});

/** Compliance states the extractor may return. Any other value is recorded as not stated. */
const QUOTATION_COMPLIANCE_STATUSES = Object.freeze(['Fully Compliant', 'Minor Exception', 'Pending Review']);

/** A stated number, or null. A missing or non-numeric value is never replaced with a default. */
function optionalNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Result for a quotation extraction that did not run or did not succeed. Every figure is null. */
function quotationExtractionFailure(status, error) {
  return {
    success: false,
    status,
    error,
    extractionMethod: null,
    unitPrice: null,
    totalPrice: null,
    lineItemQuotes: [],
  };
}

/**
 * Computes line-item amount using standard commercial formula:
 * qty * unitRate * (1 - discountPercent / 100) * (1 + gstPercent / 100).
 *
 * @param {number|string} quantity
 * @param {number|string} unitRate
 * @param {number|string} [discountPercent=0]
 * @param {number|string} [gstPercent=0]
 * @returns {number|null}
 */
function computeLineItemAmount(quantity, unitRate, discountPercent = 0, gstPercent = 0) {
  const qty = Number(quantity);
  const rate = Number(unitRate);
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate) || rate <= 0) return null;
  const discRaw = Number(discountPercent);
  const disc = Number.isFinite(discRaw) ? Math.max(0, Math.min(100, discRaw)) : 0;
  const gstRaw = Number(gstPercent);
  const gst = Number.isFinite(gstRaw) ? Math.max(0, gstRaw) : 0;
  const raw = qty * rate * (1 - disc / 100) * (1 + gst / 100);
  return Math.round(raw * 100) / 100;
}

function parseTableNumericCell(rawCell) {
  if (rawCell === null || rawCell === undefined) return null;
  const text = String(rawCell).trim();
  if (!text || /^\[.*\]$/.test(text)) {
    const inner = text.replace(/^\[|\]$/g, '').trim();
    if (!/^\d+(?:\.\d+)?$/.test(inner)) return null;
    return Number(inner);
  }
  const cleaned = text.replace(/[₹$€£,\s%]/g, '').replace(/^(?:INR|USD|EUR|GBP|AED|Rs\.?)\s*/i, '');
  if (!cleaned || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function isPlaceholderCell(rawCell) {
  const text = String(rawCell || '').trim();
  if (!text) return true;
  return /^\[(?:e\.g\.|enter|amount|optional).*\]$/i.test(text);
}

function extractHtmlTableRows(html) {
  if (!html || !/<tr\b/i.test(html)) return [];
  const rows = [];
  const rowRegex = /<tr\b[^>]*>([\s\S]*?)(?=<\/tr>|<tr\b|<\/table>|$)/gi;
  const cellRegex = /<t[dh]\b[^>]*>([\s\S]*?)(?=<\/t[dh]>|<t[dh]\b|<\/tr>|<tr\b|<\/table>|$)/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const cells = [];
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
      const cleanCell = cleanEmailText(cellMatch[1].replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
      cells.push(cleanCell);
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  return rows;
}

function normalizeHeaderLabel(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/[*₹$€£()%]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministically parses Template A quotation replies (HTML tables or plain-text pipe tables)
 * extracting unitRate, discountPercent, gstPercent, amount, and Commercial Terms.
 * Returns null if the email does not contain a valid priced Template A table so legacy
 * key-value replies fall through to Gemini AI extraction.
 *
 * @param {object} input
 * @param {Array} rfqItems
 * @returns {object|null}
 */
function parseTemplateATableReply(input = {}, rfqItems = [], rfqContext = {}) {
  const html = String(input.bodyHtml || input.htmlBody || input.html || '');
  const text = cleanEmailText(input.bodyText || input.text || '');

  const htmlRows = extractHtmlTableRows(html);
  const pipeRows = text
    .split(/\r?\n/)
    .filter((line) => line.includes('|'))
    .map((line) => line.split('|').map((cell) => cell.trim()));

  const candidateRowSets = htmlRows.length > 0 ? [htmlRows, pipeRows] : [pipeRows];
  let matchedHeader = null;
  let matchedRows = null;

  for (const rowSet of candidateRowSets) {
    const headerIdx = rowSet.findIndex((cells) => {
      const normalized = cells.map(normalizeHeaderLabel);
      const hasRate = normalized.some((h) => h.includes('unit rate') || h.includes('unit price') || h === 'rate');
      const hasDiscountOrGst = normalized.some((h) => h.includes('discount') || h.includes('gst'));
      const hasAmount = normalized.some((h) => h.includes('amount'));
      const hasItemMeta = normalized.some((h) => h.includes('description') || h === 'item' || h === 'qty' || h.includes('quantity') || h.includes('s.no') || h === 'sno');
      return hasRate && (hasDiscountOrGst || hasAmount || hasItemMeta);
    });
    if (headerIdx !== -1) {
      matchedHeader = rowSet[headerIdx].map(normalizeHeaderLabel);
      matchedRows = rowSet.slice(headerIdx + 1);
      break;
    }
  }

  if (!matchedHeader || !matchedRows || matchedRows.length === 0) {
    return null;
  }

  const colIndex = (pred) => matchedHeader.findIndex(pred);
  const sNoIdx = colIndex((h) => h.includes('s.no') || h === 'sno' || h === 'sl no');
  const descIdx = colIndex((h) => h.includes('item description') || h.includes('description') || h === 'item');
  const specsIdx = colIndex((h) => h.includes('spec'));
  const qtyIdx = colIndex((h) => h === 'qty' || h.includes('quantity'));
  const uomIdx = colIndex((h) => h === 'uom' || h === 'unit');
  const rateIdx = colIndex((h) => h.includes('unit rate') || h.includes('unit price') || h === 'rate');
  const discountIdx = colIndex((h) => h.includes('discount'));
  const gstIdx = colIndex((h) => h.includes('gst'));
  const amountIdx = colIndex((h) => h.includes('amount'));

  if (rateIdx === -1) return null;

  const lineItemQuotes = [];
  const uniqueNameMap = buildUniqueNameIndex(Array.isArray(rfqItems) ? rfqItems : []);
  let commercialTermRowsStart = matchedRows.length;

  for (let i = 0; i < matchedRows.length; i += 1) {
    const cells = matchedRows[i];
    const firstNorm = normalizeHeaderLabel(cells[0]);
    if (firstNorm === 'commercial terms' || firstNorm.startsWith('lead time') || firstNorm.startsWith('warranty') || firstNorm.startsWith('payment terms') || firstNorm.startsWith('remarks')) {
      commercialTermRowsStart = i;
      break;
    }
    if (cells.length < matchedHeader.length && cells.length <= 2) {
      commercialTermRowsStart = i;
      break;
    }

    const rawItemName = (descIdx !== -1 && cells[descIdx]) ? String(cells[descIdx]).trim() : '';
    const matchedRfqItem = rawItemName
      ? matchCanonicalRfqItem({ itemName: rawItemName }, rfqItems, uniqueNameMap)
      : (Array.isArray(rfqItems) && rfqItems[i] ? rfqItems[i] : null);
    const rawRateCell = cells[rateIdx];
    const unwrappedRateCell = typeof rawRateCell === 'string'
      ? rawRateCell.trim().replace(/^\[(.+)\]$/, '$1').trim()
      : rawRateCell;
    const parsedRate = parseUnitPriceToken(unwrappedRateCell);

    if (parsedRate.status === 'unquoted') {
      if (parsedRate.explicitNa && matchedRfqItem) {
        lineItemQuotes.push(buildUnquotedLineItem(matchedRfqItem));
      }
      continue;
    }
    if (parsedRate.status !== 'quoted') {
      continue;
    }

    const unitRate = parsedRate.value;
    const rawQty = qtyIdx !== -1 ? parseTableNumericCell(cells[qtyIdx]) : null;
    const quantity = rawQty ?? optionalNumber(matchedRfqItem?.quantity) ?? 1;
    const unwrapBracket = (val) => (typeof val === 'string' ? val.trim().replace(/^\[(.+)\]$/, '$1').trim() : val);
    const discParsed = discountIdx !== -1 ? parseOptionalPercentToken(unwrapBracket(cells[discountIdx])) : { status: 'empty', value: null };
    const gstParsed = gstIdx !== -1 ? parseOptionalPercentToken(unwrapBracket(cells[gstIdx])) : { status: 'empty', value: null };
    const discountVal = discParsed.status === 'value' ? discParsed.value : null;
    const gstVal = gstParsed.status === 'value' ? gstParsed.value : null;
    const explicitAmount = amountIdx !== -1 ? parseTableNumericCell(cells[amountIdx]) : null;
    const math = computeQuotedLineMath(quantity, unitRate, discountVal, gstVal);
    const amount = explicitAmount !== null ? explicitAmount : math.lineTotal;

    const itemName = rawItemName || matchedRfqItem?.itemName || matchedRfqItem?.description || null;
    const specs = (specsIdx !== -1 && cells[specsIdx] && cells[specsIdx] !== '-')
      ? cells[specsIdx]
      : (matchedRfqItem?.technicalSpecs || matchedRfqItem?.specification || null);
    const uom = (uomIdx !== -1 && cells[uomIdx] && cells[uomIdx] !== '-')
      ? cells[uomIdx]
      : (matchedRfqItem?.unit || matchedRfqItem?.uom || null);

    lineItemQuotes.push({
      ...(matchedRfqItem?.id ? { lineItemId: matchedRfqItem.id } : {}),
      ...(sNoIdx !== -1 && cells[sNoIdx] ? { sNo: parseTableNumericCell(cells[sNoIdx]) ?? i + 1 } : {}),
      itemName,
      ...(specs ? { specs } : {}),
      quantity,
      ...(uom ? { uom } : {}),
      unitPrice: unitRate,
      unitRate,
      discountPercent: discountVal,
      gstPercent: gstVal,
      amount,
      totalPrice: amount,
      tax: gstVal !== null ? math.lineGst : null,
      deliveryDate: null,
      isQuoted: true,
    });
  }

  const quotedTableLines = lineItemQuotes.filter((item) => item.isQuoted !== false && item.unitPrice !== null);
  if (lineItemQuotes.length === 0) {
    return null;
  }

  // Extract Commercial Terms from remaining table rows and plain text lines
  let leadTimeDays = null;
  let warranty = null;
  let warrantyYears = null;
  let paymentTerms = null;
  let remarks = '';

  const applyCommercialTerm = (label, rawVal) => {
    if (!label || isPlaceholderCell(rawVal)) return;
    const val = String(rawVal || '').trim();
    if (!val) return;
    const norm = normalizeHeaderLabel(label);
    if (norm.includes('lead time')) {
      const m = val.match(/\d+(?:\.\d+)?/);
      if (m) leadTimeDays = Math.round(Number(m[0]));
    } else if (norm.includes('warranty')) {
      warranty = val;
      const m = val.match(/\d+(?:\.\d+)?/);
      if (m) warrantyYears = Number(m[0]);
    } else if (norm.includes('payment terms')) {
      paymentTerms = val;
    } else if (norm.includes('remarks')) {
      remarks = val;
    }
  };

  const remainingTableRows = matchedRows.slice(commercialTermRowsStart);
  for (const cells of remainingTableRows) {
    if (cells.length >= 2) {
      applyCommercialTerm(cells[0], cells.slice(1).join(' | '));
    }
  }
  for (const rowSet of candidateRowSets) {
    for (const cells of rowSet) {
      if (cells.length >= 2) {
        applyCommercialTerm(cells[0], cells[1]);
      }
    }
  }
  for (const line of text.split(/\r?\n/)) {
    const kvMatch = line.match(/^\s*(Lead Time(?:\s*\(Days\))?|Warranty(?:\s*\(Years\))?|Payment Terms|Remarks)\s*[:|]\s*(.+)$/i);
    if (kvMatch) {
      applyCommercialTerm(kvMatch[1], kvMatch[2]);
    }
  }

  const totalPrice = Math.round(
    quotedTableLines.reduce((acc, item) => acc + (Number(item.amount) || 0), 0) * 100
  ) / 100;
  const totalTaxes = Math.round(
    quotedTableLines.reduce((acc, item) => acc + (Number(item.tax) || 0), 0) * 100
  ) / 100;
  const first = quotedTableLines[0] || null;

  const detectedCurrency = detectCurrencyFromText(`${input.subject || ''}\n${text}`) || normalizeCurrencyCode(rfqContext?.currency);
  return {
    success: true,
    currency: detectedCurrency,
    unitPrice: first ? first.unitRate : null,
    unitRate: first ? first.unitRate : null,
    totalPrice: quotedTableLines.length > 0 ? totalPrice : null,
    amount: quotedTableLines.length > 0 ? totalPrice : null,
    discountPercent: first ? first.discountPercent : null,
    gstPercent: first ? first.gstPercent : null,
    leadTimeDays,
    warrantyYears,
    warranty,
    paymentTerms,
    complianceStatus: null,
    remarks,
    taxes: quotedTableLines.length > 0 ? totalTaxes : null,
    deliveryCharges: null,
    deliveryDate: null,
    quotationValidity: null,
    lineItemQuotes,
    extractionMethod: 'template_a_table',
  };
}

/**
 * Extract structured vendor quotation details from email content for an RFQ.
 *
 * @param {object} input
 * @param {string} input.bodyText - Email body text (or flattened HTML)
 * @param {string} [input.subject] - Email subject
 * @param {string} [input.fromAddress] - Vendor email
 * @param {object} [rfqContext] - Target RFQ metadata for matching line items
 * @returns {Promise<object>} The extracted quotation with success:true. When extraction did not
 *   run or did not succeed, success is false and every figure is null. No value is estimated.
 */
async function extractQuotationFromEmail(input = {}, rfqContext = {}) {
  const text = input.bodyText || input.text || '';
  const rfqItems = rfqContext.extractedEntities || rfqContext.lineItems || [];

  const templateATableResult = parseTemplateATableReply(input, rfqItems, rfqContext);
  if (templateATableResult) {
    return templateATableResult;
  }

  if (!isConfigured()) {
    logger.warn('Quotation extraction not run: GEMINI_API_KEY is not set', {}, 'GEMINI');
    return quotationExtractionFailure(EXTRACTION_STATUS.NOT_CONFIGURED, QUOTATION_EXTRACTION_MESSAGES.NOT_CONFIGURED);
  }

  let extractedAttachmentText = '';
  let inlineParts = [];
  let processedAttachments = [];
  if (Array.isArray(input.attachments) && input.attachments.length > 0) {
    try {
      const parsedAttachments = quoteDocumentExtractor.extractVendorQuoteAttachments(input.attachments);
      extractedAttachmentText = parsedAttachments.extractedText || '';
      inlineParts = Array.isArray(parsedAttachments.inlineParts) ? parsedAttachments.inlineParts : [];
      processedAttachments = Array.isArray(parsedAttachments.processedAttachments) ? parsedAttachments.processedAttachments : [];
    } catch (attachErr) {
      logger.warn('Quote attachment extraction failed; continuing with email text', {
        error: attachErr.message,
      }, 'GEMINI');
    }
  }

  const rfqSummary = {
    rfqNumber: rfqContext.rfqNumber || null,
    title: rfqContext.title || '',
    category: rfqContext.category || '',
    budget: normalizeAmount(rfqContext.budget),
    lineItems: rfqItems.map((item, idx) => ({
      index: idx + 1,
      itemName: item.itemName || item.description || '',
      quantity: optionalNumber(item.quantity),
      unit: item.unit || null,
      specification: item.technicalSpecs || item.specification || '',
    })),
  };

  const attachmentSection = extractedAttachmentText
    ? `\n\nATTACHED QUOTATION DOCUMENTS (PDF/Word/Excel/CSV):\n${extractedAttachmentText}`
    : '';
  const inlineAttachmentNote = inlineParts.length > 0
    ? `\nAttached visual/PDF files provided inline: ${inlineParts.map((p) => p.fileName || p.mimeType).join(', ')}. Read pricing, quantities, taxes, lead time, and commercial terms from these attached documents as well as the email body.`
    : '';

  const prompt = `You are an enterprise procurement bid extraction system.
Analyze the following vendor email quotation response (and any attached quotation PDF, Word, Excel, CSV, or image documents) for the given RFQ and extract all commercial and technical bid parameters in strict JSON format.

RFQ DETAILS:
${JSON.stringify(rfqSummary, null, 2)}

VENDOR EMAIL CONTENT:
Subject: ${input.subject || ''}
From: ${input.fromAddress || ''}
Body:
${text}${attachmentSection}${inlineAttachmentNote}

Extract and return ONLY a JSON object with this EXACT structure:
{
  "unitPrice": Number (primary or base unit price per item, non-negative number),
  "totalPrice": Number (grand total quoted amount for the RFQ, non-negative number),
  "leadTimeDays": Number (delivery lead time in days, integer >= 0),
  "warrantyYears": Number (warranty period in years, integer >= 0),
  "paymentTerms": "String (e.g. Net 30, 100% advance, 30 days against invoice, or as stated)",
  "complianceStatus": "String (one of: 'Fully Compliant', 'Minor Exception', 'Pending Review', or null if not stated)",
  "remarks": "String (any vendor notes, exclusions, or commercial conditions stated in the email or attachments)",
  "taxes": Number (total tax or GST amount if stated, else null),
  "deliveryCharges": Number (freight or delivery charges if stated, else null),
  "deliveryDate": "String in YYYY-MM-DD if explicit delivery date is stated, else null",
  "quotationValidity": "String (quotation validity period e.g. '30 days', '15 days', or null)",
  "lineItemQuotes": [
    {
      "itemName": "String (matched RFQ line item name)",
      "quantity": Number (quoted quantity),
      "unitPrice": Number (unit rate quoted for this specific item),
      "discountPercent": Number (discount percentage offered for this item, or null if not stated),
      "gstPercent": Number (applicable GST percentage for this item, or null if not stated),
      "totalPrice": Number (line total quoted for this specific item),
      "tax": Number (tax amount for this line item if stated, else null),
      "deliveryDate": "String in YYYY-MM-DD or null"
    }
  ]
}

If a value is not stated in the email or attachments, return null for it. Never estimate a value or substitute a default (do NOT fabricate 18% GST or default discount values).
If GST (%) is missing or not mentioned for a quoted line item, return null (NEVER 0). Return 0 ONLY when the vendor explicitly states 0, 0%, 0.00, or GST-exempt.
ONLY unitPrice / unit rate (> 0) is mandatory for a new quote. Missing Total Amount, GST (%), Discount (%), Warranty, Lead Time, Payment Terms, Remarks, Qty, UOM, or Specs must NEVER cause a quote to be discarded or flagged invalid — simply return null for omitted optional fields and keep every priced line item in lineItemQuotes.
Do NOT include markdown fences, prose or explanation outside the JSON object.`;

  if (processedAttachments.length > 0) {
    logger.info('Prepared vendor quote attachments for AI extraction', {
      rfqNumber: rfqContext.rfqNumber || null,
      attachmentCount: processedAttachments.length,
      formats: processedAttachments.map((a) => a.format),
      inlinePartsCount: inlineParts.length,
      extractedChars: extractedAttachmentText.length,
    }, 'GEMINI');
  }

  const result = await generateJson({ prompt, inlineParts, label: 'vendor-quote-extraction', tier: 'email' });

  if (result.status === EXTRACTION_STATUS.SUCCESS && result.data && typeof result.data === 'object') {
    const data = result.data;
    let unitPrice = normalizeAmount(data.unitPrice);
    const statedTotal = normalizeAmount(data.totalPrice);
    // Only derive unitPrice from statedTotal on single-item RFQs (never divide across mixed/multi-line RFQs).
    if (unitPrice === null && statedTotal !== null && rfqItems.length === 1) {
      const singleQty = optionalNumber(rfqItems[0]?.quantity);
      unitPrice = singleQty && singleQty > 0 ? Math.round((statedTotal / singleQty) * 100) / 100 : statedTotal;
    }

    const leadTimeDays = optionalNumber(data.leadTimeDays);
    const warrantyYears = optionalNumber(data.warrantyYears);
    const paymentTerms = String(data.paymentTerms || '').trim() || null;
    const complianceStatus = QUOTATION_COMPLIANCE_STATUSES.includes(data.complianceStatus) ? data.complianceStatus : null;
    const remarks = String(data.remarks || '').trim();
    const taxes = normalizeAmount(data.taxes);
    const deliveryCharges = normalizeAmount(data.deliveryCharges);

    const uniqueNameMap = buildUniqueNameIndex(rfqItems);
    const lineItemQuotes = Array.isArray(data.lineItemQuotes) && data.lineItemQuotes.length > 0
      ? data.lineItemQuotes
          .map((lq) => {
            if (!lq || typeof lq !== 'object') return null;
            const matchedCanonical = matchCanonicalRfqItem(lq, rfqItems, uniqueNameMap);
            const rawUnit = lq.unitPrice;
            const parsedRate = parseUnitPriceToken(rawUnit);
            if (parsedRate.status === 'unquoted') {
              if (parsedRate.explicitNa || isNaToken(rawUnit)) {
                return buildUnquotedLineItem(matchedCanonical || lq);
              }
              return null;
            }
            if (parsedRate.status !== 'quoted') return null;
            const lqQuantity = optionalNumber(lq.quantity) ?? optionalNumber(matchedCanonical?.quantity) ?? 1;
            const lqUnit = parsedRate.value;
            const lqDiscParsed = parseOptionalPercentToken(lq.discountPercent);
            const lqGstParsed = parseOptionalPercentToken(lq.gstPercent);
            const lqDiscount = lqDiscParsed.status === 'value' ? lqDiscParsed.value : null;
            const lqGst = lqGstParsed.status === 'value' ? lqGstParsed.value : null;
            const math = computeQuotedLineMath(lqQuantity, lqUnit, lqDiscount, lqGst);
            const lqTotal = normalizeAmount(lq.totalPrice) ?? math.lineTotal;
            return {
              ...(matchedCanonical?.id ? { lineItemId: matchedCanonical.id } : {}),
              itemName: lq.itemName || matchedCanonical?.itemName || null,
              quantity: lqQuantity,
              unitPrice: lqUnit,
              discountPercent: lqDiscount,
              gstPercent: lqGst,
              totalPrice: lqTotal,
              tax: lqGst !== null ? math.lineGst : normalizeAmount(lq.tax),
              deliveryDate: lq.deliveryDate || null,
              isQuoted: true,
            };
          })
          .filter(Boolean)
      : (rfqItems.length === 1 && unitPrice !== null && unitPrice > 0
        ? rfqItems.map((rfqItem) => {
            const quantity = optionalNumber(rfqItem.quantity) ?? 1;
            const math = computeQuotedLineMath(quantity, unitPrice, null, null);
            return {
              ...(rfqItem?.id ? { lineItemId: rfqItem.id } : {}),
              itemName: rfqItem.itemName || rfqItem.description || null,
              quantity,
              unitPrice,
              discountPercent: null,
              gstPercent: null,
              totalPrice: math.lineTotal,
              tax: null,
              deliveryDate: rfqItem.targetDate || rfqContext.targetDeliveryDate || null,
              isQuoted: true,
            };
          })
        : []);

    const quotedAiLines = lineItemQuotes.filter((item) => item.isQuoted !== false && item.unitPrice !== null);
    if (unitPrice === null && quotedAiLines.length > 0) {
      unitPrice = quotedAiLines[0].unitPrice;
    }

    // The total is the stated total, or the sum of quoted line totals.
    const summedLineTotals = quotedAiLines.length > 0
      ? Math.round(quotedAiLines.reduce((acc, item) => acc + (Number(item.totalPrice) || 0), 0) * 100) / 100
      : null;
    const totalPrice = statedTotal ?? summedLineTotals;

    return {
      success: true,
      currency: normalizeCurrencyCode(rfqContext.currency),
      unitPrice,
      totalPrice,
      leadTimeDays,
      warrantyYears,
      paymentTerms,
      complianceStatus,
      remarks,
      taxes,
      deliveryCharges,
      deliveryDate: data.deliveryDate || null,
      quotationValidity: data.quotationValidity || null,
      lineItemQuotes,
      extractionMethod: 'gemini_ai',
    };
  }

  logger.warn('Gemini quotation extraction did not return a usable result', { status: result.status, error: result.error }, 'GEMINI');
  return quotationExtractionFailure(result.status || EXTRACTION_STATUS.AI_FAILED, QUOTATION_EXTRACTION_MESSAGES.AI_FAILED);
}

module.exports = {
  EXTRACTION_STATUS,
  EXTRACTION_PROMPT,
  EXTRACTION_RESPONSE_SCHEMA,
  isConfigured,
  resolveModelChain,
  resolveThinkingConfig,
  splitTextIntoChunks,
  mergeBatchMetadata,
  resolveApiKeys,
  getNextRoundRobinKeyIndex,
  getRoundRobinKeyIndex,
  setRoundRobinKeyIndex,
  resetRoundRobinKeyIndex,
  getActiveKeyIndex,
  setActiveKeyIndex,
  getActiveModelIndex,
  setActiveModelIndex,
  resetActiveModelIndex,
  checkDailyModelReset,
  setLastResetDate,
  setLastFailoverTimestamp,
  startWithFallbackModels,
  callModel,
  generateJson,
  extractResponseText,
  parseExtractionJson,
  toRawLineItems,
  buildRequestBody,
  extractLineItems,
  extractQuotationFromEmail,
  parseTemplateATableReply,
  computeLineItemAmount,
  extractSpreadsheetLineItems,
  detectCurrencyFromText,
  resolveExplicitCurrency,
  parseValidQuantity,
  matchHeaderField,
  normalizeUnit,
  extractUnitFromText,
  extractUnitFromHeader,
  clearKeyCooldowns,
  isKeyInCooldown,
  markKeyCooldown,
  getKeyCooldowns,
  isNonRetryableError,
  isLocationUnsupportedError,
  repairTruncatedJson,
  inferCategoryFromLineItems,
  inferMinorCategoryFromLineItems,
  getBackoffMs,
  parseSpreadsheetDate,
  resolveSpreadsheetExtractionMode,
  resolveSpreadsheetFullAiMaxRows,
};
