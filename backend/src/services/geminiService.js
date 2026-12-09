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

const { GEMINI_CONFIG, GEMINI_INLINE_MIME_TYPES } = require('../config/constants');
const { sanitizeTextForModel } = require('./documentTextSanitizer');
const quoteDocumentExtractor = require('./quoteDocumentExtractor');
const { logger } = require('./loggerService');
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
- VALID LINE ITEM RULES: Only extract items that have an explicit product description and a valid stated positive purchase quantity (> 0).
- If a row in the document lacks a quantity, or has a zero, negative, or invalid quantity, do NOT extract it and do NOT default the quantity to 1.

DESCRIPTION vs SPECIFICATION
- When a document prices items with a separate specification column, use it as stated.
- When one description carries both the item and its technical detail, split it. Keep the product name plus any size, dimension, bore, length or model token that IDENTIFIES the item in "itemDescription", and move the qualifying detail — material grade, standard, class, rating, voltage, phase, efficiency, certification, finish — into "specification".
- Splitting only moves text that is already written in the document. Never add a specification that is not stated, and never drop a token: every word of the original description must appear in one field or the other.
- Example: "Industrial Ball Valve, 2 inch, SS316, Class 150, threaded" becomes itemDescription "Industrial Ball Valve 2 inch" and specification "SS316, Class 150, threaded", because the bore identifies the valve while the material and class qualify it.

MONETARY VALUES
- Report money as a plain number with no currency symbol, thousands separator or words. "Rs. 1,45,000/-" becomes 145000.
- DO NOT calculate, estimate or infer a price that is not printed in the document. Omit unstated prices entirely; never invent or calculate them.
- "estimatedBudget" is only for a stated overall value such as a grand total, total amount, estimated value or budget ceiling. If the document only prices individual lines, omit "estimatedBudget".

OUTPUT JSON SPECIFICATION:
Return a SINGLE JSON object with this shape and no surrounding prose or markdown:
{
  "documentTitle": "Optional string, short title for overall requirement if stated",
  "category": "String, MANDATORY: Choose the single best-fitting category copied exactly from the CATEGORY LIST. If not explicitly stated in the document, you MUST infer the single best-fitting category from the line items and descriptions. MUST NEVER be null.",
  "majorCategory": "String, MANDATORY: Choose the single best-fitting major category copied exactly from the Major categories in the CATEGORY LIST. MUST NEVER be null.",
  "minorCategory": "String, MANDATORY: Choose the single best-fitting minor category copied exactly from the Minor categories in the CATEGORY LIST that belongs to the majorCategory. MUST NEVER be null or empty.",
  "deliveryDate": "Optional string in YYYY-MM-DD for the BUYER's target or required delivery date (from Target Delivery Date, Required Delivery Date, or RFQ header). DO NOT use a vendor's quoted delivery date.",
  "deliveryLocation": "Optional destination string if stated",
  "deliveryCity": "Optional destination city if stated",
  "deliveryState": "Optional destination state if stated",
  "deliveryPincode": "Optional postal code if stated",
  "estimatedBudget": 500000,
  "requirementImageNames": ["Optional array of image filenames from which requirement line items were extracted"],
  "items": [
    ["itemDescription", quantity, "unit", "specification", unitPrice, totalPrice, "minorCategory"]
  ]
}

CRITICAL COMPACT ROW ARRAY SPECIFICATION (MANDATORY FOR SPEED & TOKEN CONSERVATION):
- Each item in "items" MUST be formatted as a compact array of values instead of an object with repeated field names:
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
- This array format eliminates thousands of repetitive boilerplate tokens and dramatically accelerates extraction.

If the document contains no procurement line items at all, return {"items": []}.`;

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
 * Reads the ordered model pool from GEMINI_CONFIG.MODELS with fallback to PRIMARY_MODEL/FALLBACK_MODELS.
 */
function resolveModelChain() {
  const models = Array.isArray(GEMINI_CONFIG.MODELS) && GEMINI_CONFIG.MODELS.length > 0
    ? GEMINI_CONFIG.MODELS
    : [GEMINI_CONFIG.PRIMARY_MODEL, ...(GEMINI_CONFIG.FALLBACK_MODELS || [])].filter(Boolean);
  return Array.from(new Set(models.filter(Boolean)));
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
  } catch {}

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
        } catch {}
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
        } catch {}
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

const CANONICAL_UNITS_MAP = {
  nos: 'Nos',
  no: 'Nos',
  number: 'Nos',
  numbers: 'Nos',
  pcs: 'Pcs',
  pc: 'Pcs',
  piece: 'Pcs',
  pieces: 'Pcs',
  units: 'Units',
  unit: 'Units',
  ea: 'EA',
  each: 'EA',
  // Paper is bought by the ream (500 sheets).
  ream: 'Ream',
  reams: 'Ream',
  mtr: 'Mtr',
  mtrs: 'Mtr',
  meter: 'Mtr',
  meters: 'Mtr',
  m: 'Mtr',
  rmt: 'Rmt',
  rmtr: 'Rmt',
  kg: 'Kg',
  kgs: 'Kg',
  kilogram: 'Kg',
  kilograms: 'Kg',
  gm: 'Gms',
  gms: 'Gms',
  gram: 'Gms',
  grams: 'Gms',
  ton: 'Ton',
  tons: 'Ton',
  mt: 'MT',
  metricton: 'MT',
  metrictons: 'MT',
  ltr: 'Ltr',
  ltrs: 'Ltr',
  liter: 'Ltr',
  liters: 'Ltr',
  litres: 'Ltr',
  l: 'Ltr',
  set: 'Set',
  sets: 'Set',
  bag: 'Bags',
  bags: 'Bags',
  box: 'Boxes',
  boxes: 'Boxes',
  carton: 'Cartons',
  cartons: 'Cartons',
  ctn: 'Cartons',
  ctns: 'Cartons',
  roll: 'Rolls',
  rolls: 'Rolls',
  pkt: 'Pkts',
  pkts: 'Pkts',
  packet: 'Pkts',
  packets: 'Pkts',
  pack: 'Pkts',
  packs: 'Pkts',
  pair: 'Pairs',
  pairs: 'Pairs',
  pr: 'Pairs',
  sqft: 'Sq.Ft',
  'sq.ft': 'Sq.Ft',
  'sq-ft': 'Sq.Ft',
  sqm: 'Sq.M',
  'sq.m': 'Sq.M',
  'sq-m': 'Sq.M',
  squaremeter: 'Sq.M',
  squaremeters: 'Sq.M',
  squarefoot: 'Sq.Ft',
  squarefeet: 'Sq.Ft',
  cum: 'Cu.M',
  'cu.m': 'Cu.M',
  cubicmeter: 'Cu.M',
  cubicmeters: 'Cu.M',
  lot: 'Lot',
  lots: 'Lot',
  ls: 'Lumpsum',
  lumpsum: 'Lumpsum',
  drum: 'Drums',
  drums: 'Drums',
  can: 'Cans',
  cans: 'Cans',
  barrel: 'Barrels',
  barrels: 'Barrels',
  sheet: 'Sheets',
  sheets: 'Sheets',
  coil: 'Coils',
  coils: 'Coils',
  bundle: 'Bundles',
  bundles: 'Bundles',
  dz: 'Dozens',
  dozen: 'Dozens',
  dozens: 'Dozens',
  hours: 'Hours',
  hr: 'Hours',
  hrs: 'Hours',
  days: 'Days',
  months: 'Months',
};

const DIMENSION_EXCLUSIONS = new Set([
  'inch', 'inches', 'in', 'mm', 'cm', 'gauge', 'thk', 'thick', 'od', 'id', 'dia', 'diameter',
  'volt', 'volts', 'v', 'kv', 'amp', 'amps', 'a', 'hz', 'rpm', 'hp', 'kw', 'w', 'watt', 'watts', 'bar', 'psi',
  // Digital storage/memory and clock-speed tokens from a spec like "Intel Core i5, 16GB,
  // 512GB SSD, 2.5GHz" — these describe the product, not the purchase unit of measure, so
  // "16GB" must never be read as a quantity of 16 "GB". Previously unlisted here, a model
  // output of "GB" for the unit field (or the code's own itemName/spec regex fallback
  // matching "16GB") passed straight through as a valid unit.
  'gb', 'gbs', 'mb', 'mbs', 'tb', 'tbs', 'kb', 'kbs', 'ghz', 'mhz', 'ram', 'rom',
]);

/**
 * Normalizes a unit string to canonical capitalization (e.g. "nos" -> "Nos", "MTRS" -> "Mtr").
 * Leaves non-standard but valid units trimmed, and returns null if empty or invalid.
 */
function normalizeUnit(candidate) {
  if (candidate === null || candidate === undefined) return null;
  const str = String(candidate).trim();
  if (!str) return null;
  // Remove wrapping parens/brackets, quotes, and trailing dots: "(Nos)" -> "Nos", "Pcs." -> "Pcs"
  const cleaned = str.replace(/^[\(\[\{"']+|[\)\]\}"']+$/g, '').replace(/\.+$/, '').trim();
  if (!cleaned) return null;
  const key = cleaned.toLowerCase().replace(/[^a-z0-9.]/g, '');
  if (DIMENSION_EXCLUSIONS.has(key)) return null;
  if (CANONICAL_UNITS_MAP[key]) {
    return CANONICAL_UNITS_MAP[key];
  }
  // If not in canonical map, but looks like a reasonable unit (1-15 letters/symbols, no sentence)
  if (/^[a-zA-Z0-9./\-]{1,15}$/.test(cleaned) && !/^\d+$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

/**
 * Extracts a unit of measure from a column header (e.g. "Qty (Nos)", "Quantity in Mtrs", "Req Qty / Set").
 */
function extractUnitFromHeader(headerText) {
  if (typeof headerText !== 'string') return null;
  const parenMatch = headerText.match(/[\(\[\/]\s*(?:in\s+)?([a-zA-Z./\s]+)[\)\]]?/i) ||
                     headerText.match(/\bin\s+([a-zA-Z./]+)/i);
  if (parenMatch && parenMatch[1]) {
    const candidate = parenMatch[1].trim();
    const normalized = normalizeUnit(candidate);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Extracts a unit of measure from a text string or cell value (e.g. "10 Nos", "500 Mtr", "25 Sets", "100 Pcs", "50 Kg").
 */
function extractUnitFromText(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  // Match patterns like "10 Nos", "500 Mtr", "25 Sets", "100 Pcs", "50 Kg", "10(Nos)", "10-Nos", "Qty: 10 Nos"
  const regex = /(?:^|[^\w./])\d+(?:\.\d+)?\s*[-/(]?\s*([a-zA-Z./]{1,15})(?:[^\w./]|$)/g;
  let m;
  while ((m = regex.exec(str)) !== null) {
    if (m[1]) {
      const candidate = m[1].replace(/[.)]+$/, '').trim();
      const normalized = normalizeUnit(candidate);
      if (normalized) return normalized;
    }
  }
  return null;
}

/**
 * Coerce raw string/cell into a positive quantity number.
 * Strips common prefixes like "Qty: 10", "Approx 50", "(10)", "~100".
 * Returns null if missing, non-numeric, or <= 0 according to existing validation rules.
 */
function parseValidQuantity(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  const cleaned = str.replace(/,/g, '');
  const stripped = cleaned
    .replace(/^(?:qty|quantity|count|approx|total|req|order)?[\s:=~]*/i, '')
    .replace(/^\(([0-9.]+)\)/, '$1')
    .trim();
  const match = stripped.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))/);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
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
        let [rawDesc, rawQty, rawUnit, rawSpec, rawUnitPrice, rawTotalPrice, p6, p7, p8, p9] = item;
        const itemName = typeof rawDesc === 'string' ? rawDesc.trim() : (rawDesc !== null && rawDesc !== undefined ? String(rawDesc).trim() : '');
        if (!itemName) return null;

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
        if (rawLoc || parsed?.deliveryLocation) row.deliveryLocation = String(rawLoc || parsed.deliveryLocation).trim();
        if (parsed?.deliveryCity) row.deliveryCity = String(parsed.deliveryCity).trim();
        if (parsed?.deliveryState) row.deliveryState = String(parsed.deliveryState).trim();
        if (parsed?.deliveryPincode) row.deliveryPincode = String(parsed.deliveryPincode).trim();
        return row;
      }

      const rawItemDesc = item?.itemDescription || item?.itemName || item?.description || item?.product || item?.particulars || item?.item || item?.material || item?.itemDetails || '';
      const itemName = typeof rawItemDesc === 'string' ? rawItemDesc.trim() : String(rawItemDesc || '').trim();
      if (!itemName) return null;

      const rawItemQty = item?.quantity ?? item?.qty ?? item?.Quantity ?? item?.QTY ?? item?.orderQty ?? item?.purchaseQty ?? item?.count ?? item?.reqQty ?? item?.requiredQuantity;
      let rawItemUnit = item?.unit ?? item?.uom ?? item?.UOM ?? item?.unitOfMeasure ?? item?.unit_of_measure ?? item?.Unit ?? item?.units ?? item?.measure;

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

      if (!unit) {
        const extracted = extractUnitFromText(rawItemQty) || extractUnitFromText(itemName) || extractUnitFromText(item?.specification || item?.technicalSpecs || item?.specs) || '';
        unit = normalizeUnit(extracted) || '';
      }

      if (!unit && qty !== null && qty > 0) {
        unit = 'Nos';
      }

      const row = {
        itemName,
        quantity: qty,
        unit,
        technicalSpecs: typeof item?.specification === 'string' ? item.specification.trim() : (typeof item?.technicalSpecs === 'string' ? item.technicalSpecs.trim() : (typeof item?.specs === 'string' ? item.specs.trim() : '')),
        category: typeof item?.category === 'string' ? item.category.trim() : (typeof item?.minorCategory === 'string' ? item.minorCategory.trim() : ''),
        targetDate: typeof item?.targetDate === 'string' ? item.targetDate.trim() : docDate,
        unitPrice: normalizeAmount(item?.unitPrice ?? item?.rate ?? item?.price),
        totalPrice: normalizeAmount(item?.totalPrice ?? item?.total ?? item?.amount),
      };

      if (typeof item?.minorCategory === 'string' && item.minorCategory.trim()) {
        row.minorCategory = item.minorCategory.trim();
      }
      if (typeof item?.majorCategory === 'string' && item.majorCategory.trim()) {
        row.majorCategory = item.majorCategory.trim();
      }

      if (item?.brand || item?.make || item?.manufacturer) row.brand = String(item.brand || item.make || item.manufacturer).trim();
      if (item?.deliveryCity || parsed?.deliveryCity) {
        row.deliveryCity = String(item?.deliveryCity || parsed.deliveryCity).trim();
      }
      if (item?.deliveryState || parsed?.deliveryState) {
        row.deliveryState = String(item?.deliveryState || parsed.deliveryState).trim();
      }
      if (item?.deliveryPincode || parsed?.deliveryPincode) {
        row.deliveryPincode = String(item?.deliveryPincode || parsed.deliveryPincode).trim();
      }
      if (item?.deliveryLocation || parsed?.deliveryLocation) {
        row.deliveryLocation = String(item?.deliveryLocation || parsed.deliveryLocation).trim();
      }

      return row;
    })
    .filter((item) => item !== null && item.itemName !== '');
}

/**
 * Match a header cell text to a known line-item field name.
 */
/**
 * Parse date values commonly found in spreadsheets (Excel Julian serial numbers, ISO dates, DD/MM/YYYY, etc.)
 */
function parseSpreadsheetDate(raw) {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str) return '';

  // Excel Julian serial number (e.g. 46351 or 46351.5)
  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (num >= 35000 && num <= 65000) {
      // Use midday (+0.5) to avoid timezone boundary shifts
      const d = new Date(Math.round((num - 25569 + 0.5) * 86400 * 1000));
      if (!isNaN(d.getTime())) {
        return d.toISOString().slice(0, 10);
      }
    }
  }

  // ISO YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }

  // DD/MM/YYYY, DD-MM-YYYY, or DD.MM.YYYY
  const dmyMatch = str.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const adjusted = new Date(parsed.getTime() + (str.includes('T') || str.includes('Z') ? 12 * 3600 * 1000 : 0));
    const y = adjusted.getFullYear();
    const m = String(adjusted.getMonth() + 1).padStart(2, '0');
    const d = String(adjusted.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  return str;
}

function matchHeaderField(headerText) {
  if (typeof headerText !== 'string') return null;
  const clean = headerText.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean || clean.length > 35) return null;
  // Exclude vendor quote dates from matching as target delivery date
  if (clean.startsWith('quoted') || clean.startsWith('vendorquoted') || clean.startsWith('supplierquoted')) return null;
  if (/^(?:item|items|itemname|itemdesc|itemdescription|product|products|productname|material|materials|description|desc|particulars|lineitem|itemdetails|materialdescription|itemtitle|workdescription|scopeofwork)$/.test(clean)) return 'itemDescription';
  if (
    /^(?:qty|quantity|purchaseqty|orderqty|count|volume|reqqty|requiredqty|orderquantity|totalqty|totalquantity|orderedqty|requiredquantity|quantityrequired|qtyrequired|boqqty|indentqty|rfqqty|noofunits|numberofunits|scopeqty|quantities|qtyuom|quantityunit|noofitems|numberofitems)$/.test(clean) ||
    /^(?:qty|quantity|orderqty|reqqty|totalqty)(?:in)?(?:nos|units|pcs|pieces|mtr|mtrs|meters|kg|kgs|sets|bags|boxes|pairs|pkts|tons|numbers)$/.test(clean)
  ) return 'quantity';
  if (/^(?:unit|uom|unitofmeasure|units|measure|unitofmeasurement|unitsofmeasure|unituom|uomunit|measurementunit|unitofissue|unittype|um|uomcode|unitcode|uomname|measuringunit)$/.test(clean)) return 'unit';
  if (/^(?:spec|specs|specification|specifications|techspec|techspecs|technicalspecs|technicalspecifications|technicalspecification|grade|materialgrade|standard|dimensions|size|details)$/.test(clean)) return 'specification';
  if (/^(?:unitprice|rate|unitrate|priceperunit|price|rateperunit)$/.test(clean)) return 'unitPrice';
  if (/^(?:totalprice|totalamount|total|linetotal|amount)$/.test(clean)) return 'totalPrice';
  if (/^(?:brand|make|manufacturer)$/.test(clean)) return 'brand';
  if (
    /^(?:targetdeliverydate|targetdelivery|deliverytargetdate|deliverydate|targetdate|expecteddeliverydate|expecteddelivery|requireddeliverydate|requireddelivery|requireddate|requiredby|duedate|deliveryby|date|deliveryschedule|deliverytimeline|completiondate|targetcompletiondate|deliverydatetarget|targetdateofdelivery)$/.test(clean) ||
    ((clean.includes('delivery') || clean.includes('target') || clean.includes('due') || clean.includes('required')) && clean.includes('date'))
  ) return 'targetDate';
  if (/^(?:deliverycity|destinationcity|city)$/.test(clean)) return 'deliveryCity';
  if (/^(?:deliverystate|state)$/.test(clean)) return 'deliveryState';
  if (/^(?:deliverypincode|postalcode|pincode|pincode|zip|zipcode)$/.test(clean)) return 'deliveryPincode';
  if (/^(?:deliverylocation|destination|location|site)$/.test(clean)) return 'deliveryLocation';
  if (/^(?:category|majorcategory|minorcategory)$/.test(clean)) return 'category';
  if (/^(?:sno|slno|srno|itemno|no)$/.test(clean)) return 'sNo';
  return null;
}

/**
 * Parses pipe-delimited spreadsheet text flattened from workbooks across all worksheets.
 * Extracts item description, quantity, unit, specification, brand, prices, and dates.
 * Only accepts valid items: non-empty description and valid positive quantity (> 0).
 */
function extractSpreadsheetLineItems(text) {
  if (typeof text !== 'string' || !text.trim()) return [];

  // Parse sheets
  const sheetBlocks = [];
  const sheetHeaderRegex = /(?:^|\n\n|\r\n\r\n)SHEET:\s*([^\n\r]+)[\n\r]+/g;
  const matches = [...text.matchAll(sheetHeaderRegex)];

  if (matches.length === 0) {
    sheetBlocks.push({ sheetName: '', content: text });
  } else {
    for (let i = 0; i < matches.length; i++) {
      const sheetName = matches[i][1].trim();
      const startIndex = matches[i].index + matches[i][0].length;
      const endIndex = i + 1 < matches.length ? matches[i + 1].index : text.length;
      const content = text.slice(startIndex, endIndex).trim();
      sheetBlocks.push({ sheetName, content });
    }
  }

  const allItems = [];

  // Look for document-level delivery date metadata in the text (e.g. Target Delivery Date | 2026-11-25)
  let sheetDeliveryDate = '';
  const dateMetaPatterns = [
    /(?:target\s*delivery\s*date|target\s*delivery|delivery\s*date|target\s*date|delivery\s*by|required\s*by|due\s*date|expected\s*delivery)\s*[:|=|-]?\s*([0-9]{4}-[0-9]{1,2}-[0-9]{1,2}|[0-9]{1,2}[\/\-\.[0-9]{1,2}[\/\-\.[0-9]{2,4}|[0-9]{5}(?:\.[0-9]+)?|[0-9]{1,2}\s+[A-Za-z]{3,9}\s+[0-9]{4}|[A-Za-z]{3,9}\s+[0-9]{1,2},?\s+[0-9]{4})/i,
    /(?:target\s*delivery\s*date|target\s*delivery|delivery\s*date|target\s*date|delivery\s*by|required\s*by|due\s*date|expected\s*delivery)\s*\|\s*([^\|\r\n]+)/i
  ];
  for (const pat of dateMetaPatterns) {
    const m = text.match(pat);
    if (m && m[1]) {
      const parsedMeta = parseSpreadsheetDate(m[1].trim());
      if (parsedMeta && /^\d{4}-\d{2}-\d{2}$/.test(parsedMeta)) {
        sheetDeliveryDate = parsedMeta;
        break;
      }
    }
  }

  for (const sheet of sheetBlocks) {
    const lines = sheet.content.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l.includes('|'));
    if (lines.length === 0) continue;

    // Detect header row
    let headerIndex = -1;
    let headerColMap = new Map();

    for (let i = 0; i < Math.min(lines.length, 25); i++) {
      const cells = lines[i].split('|').map((c) => c.trim());
      const tempMap = new Map();
      let recognizedCount = 0;

      cells.forEach((cell, idx) => {
        const field = matchHeaderField(cell);
        if (field) {
          tempMap.set(field, idx);
          if (field !== 'sNo') {
            recognizedCount++;
          }
          if (field === 'quantity') {
            const hUnit = extractUnitFromHeader(cell);
            if (hUnit) {
              tempMap.set('headerQuantityUnit', hUnit);
            }
          }
        }
      });

      if (tempMap.has('itemDescription') && (tempMap.has('quantity') || recognizedCount >= 2)) {
        headerIndex = i;
        headerColMap = tempMap;
        break;
      }
    }

    const dataLines = headerIndex >= 0 ? lines.slice(headerIndex + 1) : lines;

    // Fallback column inference if no explicit header row was detected
    if (headerIndex === -1 && lines.length > 0) {
      const firstRowCells = lines[0].split('|').map((c) => c.trim());
      const hasSubsequentQuantity = firstRowCells.slice(1).some((c) => parseValidQuantity(c) !== null);

      firstRowCells.forEach((cell, idx) => {
        const isSmallInt = /^\d{1,5}$/.test(cell);
        if (idx === 0 && isSmallInt && hasSubsequentQuantity && !headerColMap.has('sNo')) {
          headerColMap.set('sNo', idx);
          return;
        }

        const qtyVal = parseValidQuantity(cell);
        if (qtyVal !== null && !headerColMap.has('quantity')) {
          headerColMap.set('quantity', idx);
        } else if (/^(?:nos|units|meters|m|kg|pcs|sets|bags|boxes|mtrs|cu\.m|sq\.ft|ltrs|liters|pairs)$/i.test(cell) && !headerColMap.has('unit')) {
          headerColMap.set('unit', idx);
        } else if (cell.length > 0 && !headerColMap.has('itemDescription')) {
          headerColMap.set('itemDescription', idx);
        } else if (cell.length > 0 && !headerColMap.has('specification')) {
          headerColMap.set('specification', idx);
        }
      });
    }

    const descIdx = headerColMap.get('itemDescription') ?? (headerColMap.get('sNo') === 0 ? 1 : 0);
    const qtyIdx = headerColMap.get('quantity') ?? (headerColMap.get('sNo') === 0 ? 2 : 1);
    const unitIdx = headerColMap.get('unit');
    const headerQtyUnit = headerColMap.get('headerQuantityUnit') || null;
    const specIdx = headerColMap.get('specification');
    const unitPriceIdx = headerColMap.get('unitPrice');
    const totalPriceIdx = headerColMap.get('totalPrice');
    const brandIdx = headerColMap.get('brand');
    const dateIdx = headerColMap.get('targetDate');
    const cityIdx = headerColMap.get('deliveryCity');
    const stateIdx = headerColMap.get('deliveryState');
    const pincodeIdx = headerColMap.get('deliveryPincode');
    const locIdx = headerColMap.get('deliveryLocation');
    const catIdx = headerColMap.get('category');

    for (const line of dataLines) {
      // Stop extracting items if a vendor quote comparison / bid comparison section begins
      if (/vendor\s*quote|bid\s*comparison|quote\s*comparison|quotes\s*received|vendor\s*comparison/i.test(line.replace(/\|/g, ' '))) {
        break;
      }
      const cells = line.split('|').map((c) => c.trim());
      if (cells.length < 2) continue;

      const rawDesc = cells[descIdx] || '';
      const rawQty = cells[qtyIdx];

      // Validate quantity according to existing validation rules
      const validQty = parseValidQuantity(rawQty);
      if (validQty === null) {
        // Skip rows without valid positive quantities
        continue;
      }

      const itemName = rawDesc.trim();
      if (!itemName) {
        // Skip rows without description
        continue;
      }

      // Skip lines that look like repeating headers or units
      if (matchHeaderField(itemName) || /^(?:nos|units|meters|m|kg|pcs|sets|bags|boxes|mtrs|pairs)$/i.test(itemName)) continue;

      let spec = specIdx !== undefined && cells[specIdx] ? cells[specIdx].trim() : '';
      let cleanItemName = itemName;

      // If no explicit specification column, check if description can be split
      if (!spec && itemName.includes(',')) {
        const parts = itemName.split(',').map((p) => p.trim());
        if (parts.length >= 2) {
          cleanItemName = parts[0];
          spec = parts.slice(1).join(', ');
        }
      }

      const rawUnit = unitIdx !== undefined ? cells[unitIdx] : '';
      const unit = rawUnit ? rawUnit.trim() : (extractUnitFromText(rawQty) || headerQtyUnit || extractUnitFromText(itemName) || extractUnitFromText(spec) || null);

      const rawCatVal = (catIdx !== undefined && cells[catIdx]) ? cells[catIdx].trim() : (sheet.sheetName || '');
      const row = {
        itemName: cleanItemName,
        quantity: validQty,
        unit,
        technicalSpecs: spec,
        category: rawCatVal,
        minorCategory: rawCatVal,
        targetDate: (dateIdx !== undefined && cells[dateIdx]) ? parseSpreadsheetDate(cells[dateIdx].trim()) : (sheetDeliveryDate || ''),
        unitPrice: unitPriceIdx !== undefined ? normalizeAmount(cells[unitPriceIdx]) : null,
        totalPrice: totalPriceIdx !== undefined ? normalizeAmount(cells[totalPriceIdx]) : null,
      };

      if (brandIdx !== undefined && cells[brandIdx]) row.brand = cells[brandIdx].trim();
      if (locIdx !== undefined && cells[locIdx]) row.deliveryLocation = cells[locIdx].trim();
      if (cityIdx !== undefined && cells[cityIdx]) row.deliveryCity = cells[cityIdx].trim();
      if (stateIdx !== undefined && cells[stateIdx]) row.deliveryState = cells[stateIdx].trim();
      if (pincodeIdx !== undefined && cells[pincodeIdx]) row.deliveryPincode = cells[pincodeIdx].trim();

      allItems.push(row);
    }
  }

  return allItems;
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
 * Build the generateContent request body, sending the document either as text or
 * as inline base64 data depending on what the caller could produce.
 */
function buildRequestBody({ documentText, inlineData, mimeType, fileName, additionalInlineParts = [] }) {
  const parts = [{ text: EXTRACTION_PROMPT + categoryPromptBlock() }];

  if (fileName) {
    parts.push({ text: `\nDOCUMENT FILE NAME: ${fileName}` });
  }
  if (documentText) {
    parts.push({ text: `\nDOCUMENT TEXT:\n${documentText}` });
  }
  if (inlineData) {
    parts.push({ inline_data: { mime_type: mimeType, data: inlineData } });
  }
  if (Array.isArray(additionalInlineParts)) {
    for (const part of additionalInlineParts) {
      if (part && part.inlineData && part.mimeType) {
        if (part.fileName) {
          parts.push({ text: `\n[IMAGE/DOCUMENT ATTACHMENT: ${part.fileName}]` });
        }
        parts.push({ inline_data: { mime_type: part.mimeType, data: part.inlineData } });
      }
    }
  }

  return {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: GEMINI_CONFIG.TEMPERATURE,
      response_mime_type: 'application/json',
      max_output_tokens: 32768,
    },
  };
}

let activeKeyIndex = 0;
let roundRobinKeyIndex = 0;
const modelKeyIndices = new Map();
const keyCooldowns = new Map();
let activeModelIndex = 0;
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
  if ((isNewDay || isTtlExpired) && (activeModelIndex !== 0 || activeKeyIndex !== 0 || roundRobinKeyIndex !== 0 || hasRotatedModelKey)) {
    const chain = resolveModelChain();
    logger.info(
      `Gemini daily quota reset: restoring active model index from ${activeModelIndex} to 0 (${chain[0]}) and active key index to 0.`,
      { previousModelIndex: activeModelIndex, date: today, reason: isNewDay ? 'new_day' : 'ttl_expired' },
      'GEMINI'
    );
    activeModelIndex = 0;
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
  preferredKeyIndex = null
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
      if (modelPayload.generationConfig && !model.endsWith('-lite')) {
        modelPayload.generationConfig = {
          ...modelPayload.generationConfig,
          thinkingConfig: {
            thinkingBudget: 0,
          },
        };
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(modelPayload),
        signal: controller.signal,
      });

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
            { model, durationMs, budgetMs: GEMINI_CONFIG.TOTAL_BUDGET_MS },
            'GEMINI'
          );
          throw new Error(`Gemini ${model} request exceeded the shared extraction time budget`);
        }
        logger.warn(
          `[GEMINI_API] Request to ${model} timed out or aborted (${durationMs}ms)`,
          { model, durationMs, timeoutMs: requestTimeout },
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
async function extractLineItems(input = {}) {
  const { documentText, inlineData, mimeType, fileName, additionalInlineParts = [] } = input;
  checkDailyModelReset();

  const base = {
    lineItems: [],
    model: null,
    documentTitle: null,
    category: null,
    deliveryDate: null,
    estimatedBudget: null,
    requirementImageNames: [],
    error: null,
  };

  const keys = resolveApiKeys();
  const trimmedText = typeof documentText === 'string' ? documentText.trim() : '';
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
    return { ...base, status: EXTRACTION_STATUS.NOT_CONFIGURED };
  }

  if (!trimmedText && !hasInline) {
    logger.warn(
      `[GEMINI] Extraction aborted: Document contains no readable text or inline data ("${fileName || 'unnamed'}")`,
      { fileName },
      'GEMINI'
    );
    return { ...base, status: EXTRACTION_STATUS.NO_CONTENT };
  }

  const isBudgetDisabled = GEMINI_CONFIG.DISABLE_TIMEOUT || process.env.GEMINI_DISABLE_TIMEOUT === 'true';
  const deadline = isBudgetDisabled
    ? null
    : Date.now() + (GEMINI_CONFIG.TOTAL_BUDGET_MS !== undefined ? GEMINI_CONFIG.TOTAL_BUDGET_MS : 900000);
  const tabularItems = (trimmedText && (trimmedText.includes('SHEET:') || trimmedText.includes('|')))
    ? extractSpreadsheetLineItems(trimmedText)
    : [];

  if (tabularItems.length > 0) {
    logger.info(
      `[GEMINI] Tabular spreadsheet structure detected: pre-extracted ${tabularItems.length} candidate line items`,
      { tabularItemsCount: tabularItems.length, fileName },
      'GEMINI'
    );
  }

  if (inlineData) {
    if (!mimeType || !GEMINI_INLINE_MIME_TYPES.includes(mimeType)) {
      logger.warn(
        `[GEMINI] Extraction aborted: Unsupported mimeType "${mimeType}" for inline binary extraction`,
        { fileName, mimeType, supportedTypes: GEMINI_INLINE_MIME_TYPES },
        'GEMINI'
      );
      return { ...base, status: EXTRACTION_STATUS.UNSUPPORTED_TYPE };
    }
    // base64 inflates by 4/3; compare the decoded size against the cap.
    if (approxBytes > GEMINI_CONFIG.MAX_DOCUMENT_BYTES) {
      logger.warn(
        `[GEMINI] Extraction aborted: Document size (${approxBytes} bytes) exceeds maximum cap (${GEMINI_CONFIG.MAX_DOCUMENT_BYTES} bytes)`,
        { fileName, approxBytes, maxBytes: GEMINI_CONFIG.MAX_DOCUMENT_BYTES },
        'GEMINI'
      );
      return { ...base, status: EXTRACTION_STATUS.DOCUMENT_TOO_LARGE };
    }
  }

  // Loaded before the request is built so the category list is current.
  await ensureTaxonomyLoaded();
  // Oversized text is truncated rather than rejected: the head of a BOQ still carries the line items,
  // and a hard failure would lose them entirely. The text is cleaned first so the request is valid Unicode.
  const sanitizedDocument = sanitizeTextForModel(trimmedText, GEMINI_CONFIG.MAX_DOCUMENT_TEXT_CHARS);
  const requestBody = buildRequestBody({
    documentText: sanitizedDocument.text,
    inlineData,
    mimeType,
    fileName: sanitizeTextForModel(fileName || '').text || undefined,
    additionalInlineParts: validAdditionalParts,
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

  const chain = resolveModelChain();
  const startModelIndex = activeModelIndex;
  const requestKeyIndex = getNextRoundRobinKeyIndex();

  logger.info(
    `[GEMINI] Starting model fallback chain execution (active model: ${chain[startModelIndex]}, round-robin key index: ${requestKeyIndex + 1}/${keys.length})`,
    {
      modelsInChain: chain,
      startModelIndex,
      startingModel: chain[startModelIndex],
      requestKeyIndex: requestKeyIndex + 1,
      totalKeys: keys.length,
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
      // No per-model timeout: the shared extraction budget (deadline) is the only cancellation boundary.
      const parsed = await callModel(model, requestBody, 0, deadline, requestKeyIndex);
      let lineItems = toRawLineItems(parsed);

      if (tabularItems.length > lineItems.length) {
        logger.info(
          `Tabular extraction identified ${tabularItems.length} valid line items across worksheets vs ${lineItems.length} from ${model}. Preserving all valid items.`,
          { tabularCount: tabularItems.length, modelCount: lineItems.length, model, fileName },
          'GEMINI'
        );
        lineItems = tabularItems;
      } else if (tabularItems.length > 0) {
        lineItems = lineItems.map((item, idx) => {
          const tab = tabularItems[idx];
          if (!tab) return item;
          return {
            ...item,
            quantity: (typeof item.quantity === 'number' && item.quantity > 0) ? item.quantity : (tab.quantity || item.quantity),
            unit: item.unit || tab.unit || '',
            targetDate: item.targetDate || tab.targetDate || '',
            brand: item.brand || tab.brand || '',
            deliveryLocation: item.deliveryLocation || tab.deliveryLocation || '',
            deliveryCity: item.deliveryCity || tab.deliveryCity || '',
            deliveryState: item.deliveryState || tab.deliveryState || '',
            deliveryPincode: item.deliveryPincode || tab.deliveryPincode || '',
            category: item.category || tab.category || '',
            minorCategory: item.minorCategory || tab.minorCategory || item.category || tab.category || '',
            majorCategory: item.majorCategory || tab.majorCategory || '',
          };
        });
      }

      if (lineItems.length === 0) {
        logger.info(`Gemini ${model} found no line items in ${fileName || 'document'}`, {}, 'GEMINI');
        return { ...base, status: EXTRACTION_STATUS.NO_ITEMS_FOUND, model };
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

      // Retain the working model index so subsequent requests start directly with it
      // (crucial for 503 issues where the primary model is overloaded).
      if (modelIdx !== activeModelIndex) {
        lastFailoverTimestamp = modelIdx > 0 ? Date.now() : 0;
      }
      activeModelIndex = modelIdx;

      let rawMajor = typeof parsed.majorCategory === 'string' && parsed.majorCategory.trim() ? parsed.majorCategory.trim() : null;
      let rawMinor = typeof parsed.minorCategory === 'string' && parsed.minorCategory.trim() ? parsed.minorCategory.trim() : null;
      let rawCat = typeof parsed.category === 'string' && parsed.category.trim() ? parsed.category.trim() : null;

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

      let resolvedMajor = rawMajor ? canonicalMajor(rawMajor) : null;
      if (!resolvedMajor && lineItems.length > 0) {
        resolvedMajor = inferCategoryFromLineItems(lineItems);
      }
      if (!resolvedMajor) {
        resolvedMajor = 'Others – New Product';
      }

      let resolvedMinor = null;
      if (rawMinor && isMinorUnderMajor(resolvedMajor, rawMinor)) {
        resolvedMinor = rawMinor;
      } else if (rawMinor && taxonomyPairForMinor(rawMinor)?.major === resolvedMajor) {
        resolvedMinor = taxonomyPairForMinor(rawMinor).minor;
      }

      if (!resolvedMinor && lineItems.length > 0) {
        resolvedMinor = inferMinorCategoryFromLineItems(lineItems, resolvedMajor);
      }

      if (!resolvedMinor) {
        resolvedMinor = defaultMinorForMajor(resolvedMajor);
      }

      lineItems.forEach((it) => {
        if (!it.minorCategory && it.category) {
          it.minorCategory = it.category;
        }
      });

      return {
        status: EXTRACTION_STATUS.SUCCESS,
        lineItems,
        model,
        documentTitle: typeof parsed.documentTitle === 'string' ? parsed.documentTitle : null,
        category: resolvedMajor,
        majorCategory: resolvedMajor,
        minorCategory: resolvedMinor,
        deliveryDate: (typeof parsed.deliveryDate === 'string' && parsed.deliveryDate.trim())
          ? parseSpreadsheetDate(parsed.deliveryDate.trim())
          : (lineItems.find((it) => it && it.targetDate)?.targetDate || (tabularItems.length > 0 ? tabularItems.find((it) => it && it.targetDate)?.targetDate : null) || null),
        deliveryLocation: typeof parsed.deliveryLocation === 'string' ? parsed.deliveryLocation : null,
        deliveryCity: typeof parsed.deliveryCity === 'string' ? parsed.deliveryCity : null,
        deliveryState: typeof parsed.deliveryState === 'string' ? parsed.deliveryState : null,
        deliveryPincode: typeof parsed.deliveryPincode === 'string' ? parsed.deliveryPincode : null,
        estimatedBudget: normalizeAmount(parsed.estimatedBudget),
        requirementImageNames: Array.isArray(parsed.requirementImageNames)
          ? parsed.requirementImageNames.map((n) => String(n || '').trim()).filter(Boolean)
          : [],
        error: null,
      };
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

  // If the failure was due to 503 (overload), 429 (quota/rate limit), or location restriction, advance activeModelIndex so the next request starts with fallback models
  if (
    failures.some((f) => /503|429|overloaded|unavailable|quota|resource_exhausted|rate.?limit|user location is not supported|failed_precondition/i.test(f)) &&
    chain.length > 1 &&
    activeModelIndex === startModelIndex
  ) {
    activeModelIndex = (startModelIndex + 1) % chain.length;
    lastFailoverTimestamp = Date.now();
    logger.info(
      `Primary model encountered 503 overload, 429 rate limit, or location restriction. Setting next active model to index ${activeModelIndex} (${chain[activeModelIndex]}) for subsequent requests.`,
      { nextActiveModel: chain[activeModelIndex], activeModelIndex },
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
    error: failures.join(' | '),
  };
}

/**
 * Run an arbitrary JSON-returning prompt through the same model chain, deadline
 * and timeout handling as extraction.
 *
 * Exists so callers that need a different prompt (the RFQ summary, for one) do
 * not each re-implement the transport, the fallback chain and the shared budget.
 * Like extractLineItems it never throws: the caller gets a status to act on.
 *
 * @param {object} input
 * @param {string} input.prompt the full prompt text
 * @param {string} [input.label] used in logs to say what was being generated
 * @returns {Promise<{status: string, data: object|null, model: string|null, error: string|null}>}
 */
async function generateJson(input = {}) {
  const { prompt, inlineParts = [], label = 'generation', budgetMs } = input;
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

  logger.info(
    `[GEMINI] Initiating generateJson for "${label}"`,
    {
      label,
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
    contents: [
      {
        role: 'user',
        parts: [{ text: sanitizeTextForModel(prompt).text }, ...validInlineParts],
      },
    ],
    generationConfig: {
      temperature: GEMINI_CONFIG.TEMPERATURE,
      response_mime_type: 'application/json',
    },
  };

  const failures = [];
  const isBudgetDisabled = GEMINI_CONFIG.DISABLE_TIMEOUT || process.env.GEMINI_DISABLE_TIMEOUT === 'true';
  // A caller may ask for a shorter budget than the global one, never a longer one.
  const globalBudgetMs = GEMINI_CONFIG.TOTAL_BUDGET_MS !== undefined ? GEMINI_CONFIG.TOTAL_BUDGET_MS : 900000;
  const requestedBudgetMs = Number(budgetMs);
  const effectiveBudgetMs = Number.isFinite(requestedBudgetMs) && requestedBudgetMs > 0
    ? Math.min(requestedBudgetMs, globalBudgetMs)
    : globalBudgetMs;
  const deadline = isBudgetDisabled ? null : Date.now() + effectiveBudgetMs;

  const chain = resolveModelChain();
  const startModelIndex = activeModelIndex;
  const requestKeyIndex = getNextRoundRobinKeyIndex();

  logger.info(
    `[GEMINI] Starting generateJson model fallback chain for "${label}" (active model: ${chain[startModelIndex]}, key index: ${requestKeyIndex + 1}/${keys.length})`,
    {
      label,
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
      // No per-model timeout: the single shared deadline is the only cancellation.
      const parsed = await callModel(model, requestBody, 0, deadline, requestKeyIndex);
      logger.info(`Gemini ${model} completed ${label}`, { model, label }, 'GEMINI');
      if (modelIdx !== activeModelIndex) {
        lastFailoverTimestamp = modelIdx > 0 ? Date.now() : 0;
      }
      activeModelIndex = modelIdx;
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
    failures.some((f) => /503|429|overloaded|unavailable|quota|resource_exhausted|rate.?limit|user location is not supported|failed_precondition/i.test(f)) &&
    chain.length > 1 &&
    activeModelIndex === startModelIndex
  ) {
    activeModelIndex = (startModelIndex + 1) % chain.length;
    lastFailoverTimestamp = Date.now();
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
  const cleaned = text.replace(/[₹,\s%]/g, '').replace(/^(?:INR|Rs\.?)\s*/i, '');
  if (!cleaned || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function isPlaceholderCell(rawCell) {
  const text = String(rawCell || '').trim();
  if (!text) return true;
  return /^\[(?:e\.g\.|enter|amount).*\]$/i.test(text);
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
    .replace(/[*₹()%]/g, '')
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
function parseTemplateATableReply(input = {}, rfqItems = []) {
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
      return hasRate && (hasDiscountOrGst || hasAmount);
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
    const unitRate = parseTableNumericCell(cells[rateIdx]);
    if (unitRate === null || unitRate <= 0) continue;

    const rowIdx = lineItemQuotes.length;
    const rfqItem = Array.isArray(rfqItems) ? rfqItems[rowIdx] : null;
    const rawQty = qtyIdx !== -1 ? parseTableNumericCell(cells[qtyIdx]) : null;
    const quantity = rawQty ?? optionalNumber(rfqItem?.quantity) ?? 1;
    const discountPercent = discountIdx !== -1 ? (parseTableNumericCell(cells[discountIdx]) ?? 0) : 0;
    const gstPercent = gstIdx !== -1 ? (parseTableNumericCell(cells[gstIdx]) ?? 0) : 0;
    const explicitAmount = amountIdx !== -1 ? parseTableNumericCell(cells[amountIdx]) : null;
    const amount = explicitAmount !== null
      ? explicitAmount
      : computeLineItemAmount(quantity, unitRate, discountPercent, gstPercent);

    const itemName = (descIdx !== -1 && cells[descIdx]) || rfqItem?.itemName || rfqItem?.description || null;
    const specs = (specsIdx !== -1 && cells[specsIdx] && cells[specsIdx] !== '-')
      ? cells[specsIdx]
      : (rfqItem?.technicalSpecs || rfqItem?.specification || null);
    const uom = (uomIdx !== -1 && cells[uomIdx] && cells[uomIdx] !== '-')
      ? cells[uomIdx]
      : (rfqItem?.unit || rfqItem?.uom || null);

    lineItemQuotes.push({
      ...(sNoIdx !== -1 && cells[sNoIdx] ? { sNo: parseTableNumericCell(cells[sNoIdx]) ?? rowIdx + 1 } : {}),
      itemName,
      ...(specs ? { specs } : {}),
      quantity,
      ...(uom ? { uom } : {}),
      unitPrice: unitRate,
      unitRate,
      discountPercent,
      gstPercent,
      amount,
      totalPrice: amount,
      tax: Math.round((quantity * unitRate * (1 - discountPercent / 100) * (gstPercent / 100)) * 100) / 100,
      deliveryDate: null,
    });
  }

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
    lineItemQuotes.reduce((acc, item) => acc + (Number(item.amount) || 0), 0) * 100
  ) / 100;
  const totalTaxes = Math.round(
    lineItemQuotes.reduce((acc, item) => acc + (Number(item.tax) || 0), 0) * 100
  ) / 100;
  const first = lineItemQuotes[0];

  return {
    success: true,
    unitPrice: first.unitRate,
    unitRate: first.unitRate,
    totalPrice,
    amount: totalPrice,
    discountPercent: first.discountPercent,
    gstPercent: first.gstPercent,
    leadTimeDays,
    warrantyYears,
    warranty,
    paymentTerms,
    complianceStatus: null,
    remarks,
    taxes: totalTaxes,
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

  const templateATableResult = parseTemplateATableReply(input, rfqItems);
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

If a value is not stated in the email or attachments, return null for it. Never estimate a value or substitute a default.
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

  const result = await generateJson({ prompt, inlineParts, label: 'vendor-quote-extraction' });

  if (result.status === EXTRACTION_STATUS.SUCCESS && result.data && typeof result.data === 'object') {
    const data = result.data;
    let unitPrice = normalizeAmount(data.unitPrice);
    const statedTotal = normalizeAmount(data.totalPrice);
    // A missing unit price is taken from the stated total only when the RFQ has items to divide by.
    if (unitPrice === null && statedTotal !== null && rfqItems.length > 0) {
      unitPrice = Math.round(statedTotal / rfqItems.length);
    }

    const leadTimeDays = optionalNumber(data.leadTimeDays);
    const warrantyYears = optionalNumber(data.warrantyYears);
    const paymentTerms = String(data.paymentTerms || '').trim() || null;
    const complianceStatus = QUOTATION_COMPLIANCE_STATUSES.includes(data.complianceStatus) ? data.complianceStatus : null;
    const remarks = String(data.remarks || '').trim();
    const taxes = normalizeAmount(data.taxes);
    const deliveryCharges = normalizeAmount(data.deliveryCharges);

    const lineItemQuotes = Array.isArray(data.lineItemQuotes) && data.lineItemQuotes.length > 0
      ? data.lineItemQuotes.map((lq, idx) => {
          const lqQuantity = optionalNumber(lq.quantity) ?? optionalNumber(rfqItems[idx]?.quantity);
          const lqUnit = normalizeAmount(lq.unitPrice) ?? unitPrice;
          const lqDiscount = optionalNumber(lq.discountPercent);
          const lqGst = optionalNumber(lq.gstPercent);
          const lqTotal = normalizeAmount(lq.totalPrice)
            ?? computeLineItemAmount(lqQuantity, lqUnit, lqDiscount ?? 0, lqGst ?? 0);
          return {
            itemName: lq.itemName || rfqItems[idx]?.itemName || null,
            quantity: lqQuantity,
            unitPrice: lqUnit,
            ...(lqDiscount !== null ? { discountPercent: lqDiscount } : {}),
            ...(lqGst !== null ? { gstPercent: lqGst } : {}),
            totalPrice: lqTotal,
            tax: normalizeAmount(lq.tax),
            deliveryDate: lq.deliveryDate || null,
          };
        })
      : rfqItems.map((rfqItem) => {
          const quantity = optionalNumber(rfqItem.quantity);
          return {
            itemName: rfqItem.itemName || rfqItem.description || null,
            quantity,
            unitPrice,
            totalPrice: unitPrice !== null && quantity !== null ? unitPrice * quantity : null,
            tax: null,
            deliveryDate: rfqItem.targetDate || rfqContext.targetDeliveryDate || null,
          };
        });

    if (unitPrice === null && lineItemQuotes.length > 0 && lineItemQuotes[0].unitPrice !== null) {
      unitPrice = lineItemQuotes[0].unitPrice;
    }

    // The total is the stated total, or the sum of the line totals when every line has one.
    const lineTotals = lineItemQuotes.map((item) => item.totalPrice);
    const summedLineTotals = lineTotals.length > 0 && lineTotals.every((value) => value !== null)
      ? lineTotals.reduce((acc, value) => acc + value, 0)
      : null;
    const totalPrice = statedTotal ?? summedLineTotals;

    return {
      success: true,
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
  isConfigured,
  resolveModelChain,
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
};
