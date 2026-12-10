const {
  CANONICAL_UNITS_MAP,
  DIMENSION_EXCLUSIONS,
  normalizeUnit,
  extractUnitFromHeader,
  extractUnitFromText,
  parseValidQuantity,
} = require('../src/services/unitNormalization');

describe('unitNormalization shared service', () => {
  test('exports frozen canonical units map and dimension exclusions including digital storage & currency', () => {
    expect(CANONICAL_UNITS_MAP.nos).toBe('Nos');
    expect(CANONICAL_UNITS_MAP.mtrs).toBe('Mtr');
    expect(DIMENSION_EXCLUSIONS.has('gb')).toBe(true);
    expect(DIMENSION_EXCLUSIONS.has('ghz')).toBe(true);
    expect(DIMENSION_EXCLUSIONS.has('inr')).toBe(true);
    expect(DIMENSION_EXCLUSIONS.has('gst')).toBe(true);
  });

  test('normalizeUnit canonicalizes valid units and rejects dimensions, numbers, empty, or overly long strings', () => {
    expect(normalizeUnit('nos')).toBe('Nos');
    expect(normalizeUnit('(Pcs.)')).toBe('Pcs');
    expect(normalizeUnit('MTRS')).toBe('Mtr');
    expect(normalizeUnit('kilograms')).toBe('Kg');
    expect(normalizeUnit('custom-pack')).toBe('custom-pack');
    expect(normalizeUnit('GB')).toBeNull();
    expect(normalizeUnit('GHz')).toBeNull();
    expect(normalizeUnit('mm')).toBeNull();
    expect(normalizeUnit('INR')).toBeNull();
    expect(normalizeUnit('12345')).toBeNull();
    expect(normalizeUnit('this is way too long to be a unit')).toBeNull();
    expect(normalizeUnit('')).toBeNull();
    expect(normalizeUnit('   ')).toBeNull();
    expect(normalizeUnit('()')).toBeNull();
    expect(normalizeUnit(null)).toBeNull();
    expect(normalizeUnit(undefined)).toBeNull();
  });

  test('extractUnitFromHeader parses parenthetical, slash, bracket, and "in" unit patterns', () => {
    expect(extractUnitFromHeader('Qty (Nos)')).toBe('Nos');
    expect(extractUnitFromHeader('Quantity in Mtrs')).toBe('Mtr');
    expect(extractUnitFromHeader('Req Qty [Sets]')).toBe('Set');
    expect(extractUnitFromHeader('Order Qty / Kg')).toBe('Kg');
    expect(extractUnitFromHeader('Size (mm)')).toBeNull();
    expect(extractUnitFromHeader('Bare Quantity')).toBeNull();
    expect(extractUnitFromHeader(null)).toBeNull();
    expect(extractUnitFromHeader(123)).toBeNull();
  });

  test('extractUnitFromText skips dimension tokens like 16GB and extracts genuine purchase units', () => {
    expect(extractUnitFromText('10 Nos')).toBe('Nos');
    expect(extractUnitFromText('Qty: 25-Sets')).toBe('Set');
    expect(extractUnitFromText('50(Pcs)')).toBe('Pcs');
    expect(extractUnitFromText('Intel Core i5 16GB RAM 512GB SSD 2.5GHz')).toBeNull();
    expect(extractUnitFromText('Intel Core i5 16GB RAM - 20 Nos')).toBe('Nos');
    expect(extractUnitFromText('')).toBeNull();
    expect(extractUnitFromText(null)).toBeNull();
  });

  test('parseValidQuantity handles numeric, comma-formatted, prefixed, and invalid quantities', () => {
    expect(parseValidQuantity(15)).toBe(15);
    expect(parseValidQuantity(0)).toBeNull();
    expect(parseValidQuantity(-3)).toBeNull();
    expect(parseValidQuantity(NaN)).toBeNull();
    expect(parseValidQuantity('1,250.5')).toBe(1250.5);
    expect(parseValidQuantity('Qty: 40 Nos')).toBe(40);
    expect(parseValidQuantity('Approx ~75')).toBe(75);
    expect(parseValidQuantity('(12)')).toBe(12);
    expect(parseValidQuantity('0 Nos')).toBeNull();
    expect(parseValidQuantity('N/A')).toBeNull();
    expect(parseValidQuantity('   ')).toBeNull();
    expect(parseValidQuantity(null)).toBeNull();
  });
});
