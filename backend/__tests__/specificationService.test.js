const { toSpecificationText, finalizeSpecification } = require('../src/services/specificationService');
const { VALIDATION_SCHEMAS } = require('../src/config/validationSchemas');
const { logger } = require('../src/services/loggerService');

const MAX_LENGTH = VALIDATION_SCHEMAS.createRFQLineItem.technicalSpecs.maxLength;

describe('specificationService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('toSpecificationText', () => {
    test('renders strings, numbers, arrays and labelled objects', () => {
      expect(toSpecificationText('  SS316 ')).toBe('SS316');
      expect(toSpecificationText(8.8)).toBe('8.8');
      expect(toSpecificationText(['SS316', '', null, 'PN16'])).toBe('SS316 | PN16');
      expect(toSpecificationText({ Grade: '8.8', Finish: '', Size: ['M16', '60mm'] })).toBe('Grade: 8.8 | Size: M16 | 60mm');
    });

    test('returns an empty string for anything else', () => {
      expect(toSpecificationText(null)).toBe('');
      expect(toSpecificationText(undefined)).toBe('');
      expect(toSpecificationText(true)).toBe('');
    });
  });

  describe('finalizeSpecification', () => {
    test('adds a make the specification does not name', () => {
      expect(finalizeSpecification('IE3, 415V', 'ABB')).toBe('IE3, 415V | Brand: ABB');
      expect(finalizeSpecification('', 'ABB')).toBe('Brand: ABB');
      expect(finalizeSpecification('Fits AT04-4P-BLK', 'AT04-4P')).toBe('Fits AT04-4P-BLK | Brand: AT04-4P');
    });

    test('leaves the specification alone when the make is stated, blank or a placeholder', () => {
      expect(finalizeSpecification('Manufacturer: Deutsch', 'DEUTSCH')).toBe('Manufacturer: Deutsch');
      expect(finalizeSpecification(' PN16 ', '')).toBe('PN16');
      expect(finalizeSpecification('PN16', '--')).toBe('PN16');
      expect(finalizeSpecification(undefined, undefined)).toBe('');
    });

    test('drops entries naming prices, suppliers or buyer staff, and keeps technical ones', () => {
      const answered = [
        'Mfg Part ID: DT06-3S', 'PRICE: 42.50', 'Last Vendor: Acme Traders', 'Cost Center: CC-4410',
        'Requester Email: r@buyer.example', 'Flow Rate: 50', 'Value: 10K', 'Approved Make: Baliga', 'IP66, grey',
      ].join(' | ');
      expect(finalizeSpecification(answered)).toBe(
        'Mfg Part ID: DT06-3S | Flow Rate: 50 | Value: 10K | Approved Make: Baliga | IP66, grey'
      );
      expect(finalizeSpecification('IP66, Cost Center: CC-1, GL Code: 6, ratio 2:1, grey')).toBe('IP66, ratio 2:1, grey');
    });

    test('shortens the text but keeps the make when over the RFQ limit', () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      const withMake = finalizeSpecification('word '.repeat(500), 'Kirloskar');
      expect(withMake.length).toBeLessThanOrEqual(MAX_LENGTH);
      expect(withMake.endsWith('… | Brand: Kirloskar')).toBe(true);

      const textOnly = finalizeSpecification('y'.repeat(MAX_LENGTH + 1));
      expect(textOnly).toHaveLength(MAX_LENGTH);
      expect(textOnly.endsWith('…')).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ maxLength: MAX_LENGTH }), 'SPECIFICATION');
    });
  });
});
