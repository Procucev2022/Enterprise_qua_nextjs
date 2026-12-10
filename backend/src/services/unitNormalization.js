/**
 * Shared Unit of Measure & Quantity Normalization Service
 *
 * Single source of truth for canonical unit mapping, technical dimension
 * exclusions (e.g. "16GB", "2.5GHz", "100mm" must never be read as purchase
 * units of measure), header unit extraction, and positive quantity parsing.
 *
 * Shared across geminiService, spreadsheetExtractionService, and
 * rfqIngestionService so unit rules never drift across pipeline stages.
 */

const CANONICAL_UNITS_MAP = Object.freeze({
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
  metre: 'Mtr',
  metres: 'Mtr',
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
  tonne: 'Ton',
  tonnes: 'Ton',
  mt: 'MT',
  metricton: 'MT',
  metrictons: 'MT',
  ltr: 'Ltr',
  ltrs: 'Ltr',
  liter: 'Ltr',
  liters: 'Ltr',
  litre: 'Ltr',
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
});

const DIMENSION_EXCLUSIONS = new Set([
  'inch', 'inches', 'in', 'mm', 'cm', 'gauge', 'thk', 'thick', 'od', 'id', 'dia', 'diameter',
  'volt', 'volts', 'v', 'kv', 'amp', 'amps', 'a', 'hz', 'rpm', 'hp', 'kw', 'w', 'watt', 'watts', 'bar', 'psi',
  // Digital storage/memory and clock-speed tokens from specs like "Intel Core i5, 16GB, 512GB SSD, 2.5GHz"
  'gb', 'gbs', 'mb', 'mbs', 'tb', 'tbs', 'kb', 'kbs', 'ghz', 'mhz', 'ram', 'rom',
  // Currency & tax abbreviations must never be mistaken for purchase UOM
  'rs', 'inr', 'usd', 'eur', 'gst', 'igst', 'cgst', 'sgst',
]);

/**
 * Normalizes a unit string to canonical capitalization (e.g. "nos" -> "Nos", "MTRS" -> "Mtr").
 * Rejects technical dimension tokens (mm, V, GB, GHz, etc.) and returns null if empty or invalid.
 */
function normalizeUnit(candidate) {
  if (candidate === null || candidate === undefined) return null;
  const str = String(candidate).trim();
  if (!str) return null;
  const cleaned = str.replace(/^[\(\[\{"']+|[\)\]\}"']+$/g, '').replace(/\.+$/, '').trim();
  if (!cleaned) return null;
  const key = cleaned.toLowerCase().replace(/[^a-z0-9.]/g, '');
  if (DIMENSION_EXCLUSIONS.has(key)) return null;
  if (CANONICAL_UNITS_MAP[key]) {
    return CANONICAL_UNITS_MAP[key];
  }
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
  const parenMatch =
    headerText.match(/[\(\[\/]\s*(?:in\s+)?([a-zA-Z./\s]+)[\)\]]?/i) ||
    headerText.match(/\bin\s+([a-zA-Z./]+)/i);
  if (parenMatch && parenMatch[1]) {
    const candidate = parenMatch[1].trim();
    const normalized = normalizeUnit(candidate);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Extracts a unit of measure from a text string or cell value (e.g. "10 Nos", "500 Mtr", "25 Sets").
 */
function extractUnitFromText(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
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
 * Coerce a raw string/number into a positive quantity number.
 * Strips common prefixes like "Qty: 10", "Approx 50", "(10)", "~100".
 * Returns null if missing, non-numeric, or <= 0.
 */
function parseValidQuantity(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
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

module.exports = {
  CANONICAL_UNITS_MAP,
  DIMENSION_EXCLUSIONS,
  normalizeUnit,
  extractUnitFromHeader,
  extractUnitFromText,
  parseValidQuantity,
};
