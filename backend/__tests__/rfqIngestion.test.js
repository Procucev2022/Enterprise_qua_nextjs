const request = require('supertest');

const app = require('../src/app');
const ingestion = require('../src/services/rfqIngestionService');
const storeService = require('../src/services/storeService');
const rfqSummaryService = require('../src/services/rfqSummaryService');
const { RFQ_CATEGORY_CLASSIFICATION, RFQ_INGESTION_CONFIG } = require('../src/config/constants');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');
const { CATEGORY_TAXONOMY_FIXTURE: taxonomy } = require('./fixtures/categoryTaxonomy');
const { authHeader } = require('./testHelpers');

const { STATUS, CONFIDENCE, DOMAIN_KEYWORD_MAP } = RFQ_CATEGORY_CLASSIFICATION;

// classifyLineItem resolves against an index the service loads from
// `category_division`. The suite must not reach a real database, so the index is
// primed from the captured master before each test and cleared afterwards.
beforeEach(() => {
  ingestion.primeTaxonomyIndex(taxonomy);
});

afterEach(() => {
  ingestion.resetTaxonomyIndex();
  jest.restoreAllMocks();
});

describe('RFQ ingestion service (AI line-item classification)', () => {
  describe('ensureTaxonomyLoaded', () => {
    test('returns existing index if loaded and fresh', async () => {
      ingestion.primeTaxonomyIndex(taxonomy);
      const result = await ingestion.ensureTaxonomyLoaded();
      expect(result.groupCount).toBeGreaterThan(0);
    });

    test('loads from buyerProfileQueries when reset', async () => {
      ingestion.resetTaxonomyIndex();
      jest.spyOn(buyerProfileQueries, 'findCategoryTaxonomy').mockResolvedValueOnce(taxonomy);
      const result = await ingestion.ensureTaxonomyLoaded();
      expect(result.groupCount).toBeGreaterThan(0);
      expect(result.majorByKey.size).toBeGreaterThan(0);
    });

    test('falls back to default taxonomy if query returns empty array', async () => {
      ingestion.resetTaxonomyIndex();
      jest.spyOn(buyerProfileQueries, 'findCategoryTaxonomy').mockResolvedValueOnce([]);
      const result = await ingestion.ensureTaxonomyLoaded();
      expect(result.groupCount).toBeGreaterThan(0);
    });

    test('falls back to default taxonomy if query throws error', async () => {
      ingestion.resetTaxonomyIndex();
      jest.spyOn(buyerProfileQueries, 'findCategoryTaxonomy').mockRejectedValueOnce(new Error('DB failure'));
      const result = await ingestion.ensureTaxonomyLoaded();
      expect(result.groupCount).toBeGreaterThan(0);
    });
  });
  // ── Generic category detection ─────────────────────────────────────────────
  describe('isGenericCategory', () => {
    test.each(['', '   ', 'various', 'Multiple', 'NOT SPECIFIED', 'n/a', 'misc', 'general goods'])(
      'treats %s as carrying no routing value',
      (value) => {
        expect(ingestion.isGenericCategory(value)).toBe(true);
      }
    );

    test.each([null, undefined, 42, {}])('treats the non-string %p as generic', (value) => {
      expect(ingestion.isGenericCategory(value)).toBe(true);
    });

    test.each(['Pumps & Accessories', 'Cables', 'TMT BARS'])('accepts the real category %s', (value) => {
      expect(ingestion.isGenericCategory(value)).toBe(false);
    });
  });

  // ── Keyword matching ───────────────────────────────────────────────────────
  describe('matchByKeyword', () => {
    test('prefers the longest keyword so a specific phrase wins', () => {
      // 'circuit breaker' and 'breaker'-like entries both appear; the specific
      // phrase must decide the minor category.
      expect(ingestion.matchByKeyword('400A Circuit Breaker MCCB').minor).toBe('Circuit Breakers');
      expect(ingestion.matchByKeyword('Centrifugal Pump 500 GPM').minor).toBe('Pumps & Accessories');
    });

    test.each([
      ['Flanged Gate Valve 4-inch', 'Hoses, Valves & Fittings'],
      ['XLPE Armoured Copper Cable', 'Cables'],
      ['Fe500D TMT Rebar 16mm', 'TMT BARS'],
      ['Rotary Screw Compressor', 'Compressors & Accessories'],
      ['Form 4b LV Switchgear', 'Electrical-Lv Switch Gears'],
    ])('maps %s to %s', (text, expected) => {
      expect(ingestion.matchByKeyword(text).minor).toBe(expected);
    });

    test('returns null when nothing matches so the caller can fall through', () => {
      expect(ingestion.matchByKeyword('Assorted unclassifiable widget')).toBeNull();
      expect(ingestion.matchByKeyword('')).toBeNull();
      expect(ingestion.matchByKeyword(null)).toBeNull();
    });
  });

  // ── Classification precedence, mirroring the Java service ──────────────────
  describe('classifyLineItem precedence', () => {
    test('1. an explicit item category wins over any keyword in the text', () => {
      const result = ingestion.classifyLineItem({
        itemName: 'Centrifugal Pump 500 GPM',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Bearings & Accessories',
      });
      expect(result.minorCategory).toBe('Bearings & Accessories');
      expect(result.classificationStatus).toBe(STATUS.EXPLICIT);
      expect(result.categoryConfidence).toBe(CONFIDENCE.EXPLICIT);
    });

    test('2. a payload-level category applies when the item has none', () => {
      const result = ingestion.classifyLineItem({ itemName: 'Unclassifiable widget' }, 'Panels');
      expect(result.minorCategory).toBe('Panels');
      expect(result.classificationStatus).toBe(STATUS.EXPLICIT);
    });

    test('2b. a generic payload category does not short-circuit keyword matching', () => {
      const result = ingestion.classifyLineItem({ itemName: 'Centrifugal Pump' }, 'various');
      expect(result.minorCategory).toBe('Pumps & Accessories');
      expect(result.classificationStatus).toBe(STATUS.KEYWORD);
    });

    test('3. keyword matching reads the technical specification too', () => {
      const result = ingestion.classifyLineItem({
        itemName: 'Unnamed assembly',
        technicalSpecs: 'ANSI 150 flanged gate valve body',
      });
      expect(result.minorCategory).toBe('Hoses, Valves & Fittings');
      expect(result.categoryConfidence).toBe(CONFIDENCE.KEYWORD);
    });

    // Left blank rather than stamped with a placeholder. The previous default,
    // 'General Procurement' / 'General Industrial Goods', is not a row in
    // category_division, so neither dropdown could render it: the row arrived
    // looking empty but carried a value validation accepted, which let an
    // unclassified item be dispatched under a category no vendor is mapped to.
    test('4. leaves an unmatched item unclassified and flags it for review', () => {
      const result = ingestion.classifyLineItem({ itemName: 'Assorted unclassifiable widget' });
      expect(result).toMatchObject({
        majorCategory: '',
        minorCategory: '',
        category: '',
        classificationStatus: STATUS.DEFAULT,
        categoryConfidence: CONFIDENCE.DEFAULT,
      });
    });

    test('4c. passes a document-stated category through as the minor when it is not in the taxonomy', () => {
      // The document categorised the item ("Medical Equipment"), but the master
      // has no such category. Rather than dropping it to blank, the stated value
      // is passed through as the minor (major stays blank, flagged DEFAULT) so the
      // wizard can show and keep it. A generic placeholder is still ignored.
      const kept = ingestion.classifyLineItem({ itemName: 'Patient Monitor', category: 'Medical Equipment' });
      expect(kept).toMatchObject({
        majorCategory: '',
        minorCategory: 'Medical Equipment',
        category: 'Medical Equipment',
        classificationStatus: STATUS.DEFAULT,
      });

      const genericIgnored = ingestion.classifyLineItem({ itemName: 'Mystery item', category: 'various' });
      expect(genericIgnored.minorCategory).toBe('');
    });

    test('4b. leaves an item unclassified when the taxonomy index has not loaded', () => {
      // A failed taxonomy read degrades to keyword matching and flags the rest;
      // it never invents a category.
      ingestion.resetTaxonomyIndex();
      const result = ingestion.classifyLineItem({ itemName: 'Assorted unclassifiable widget' });
      expect(result.majorCategory).toBe('');
      expect(result.classificationStatus).toBe(STATUS.DEFAULT);
    });

    test('keeps an explicit major category alongside a payload-level minor', () => {
      const result = ingestion.classifyLineItem(
        { itemName: 'Widget', majorCategory: 'Civil Works' },
        'Roofing Sheets'
      );
      expect(result.majorCategory).toBe('Civil Works');
      expect(result.minorCategory).toBe('Roofing Sheets');
    });
  });

  // ── Every emitted pair must exist in the shared taxonomy ───────────────────
  // The review grid builds its two dropdowns from categories.json: the major
  // select lists the majors and the minor select lists only the minors under the
  // chosen major. A pair outside that file has no matching option, so the select
  // renders blank — which is how extracted items reached the buyer with both
  // category fields apparently empty.
  describe('classification resolves against the shared taxonomy', () => {
    const majors = new Set(taxonomy.map((group) => group.majorCategory));
    const pairs = new Set(
      taxonomy.flatMap((group) =>
        group.minorCategories.map((minor) => `${group.majorCategory}||${minor}`)
      )
    );
    const isRenderable = (result) =>
      pairs.has(`${result.majorCategory}||${result.minorCategory}`);

    test('every domain keyword maps to a pair that exists in the taxonomy', () => {
      const broken = Object.entries(DOMAIN_KEYWORD_MAP)
        .filter(([, pair]) => !pairs.has(`${pair.major}||${pair.minor}`))
        .map(([keyword]) => keyword);
      expect(broken).toEqual([]);
    });

    // The model names a minor and almost never a major, which used to leave the
    // major stamped with a placeholder that is not in the taxonomy at all.
    test('derives the major from the taxonomy when only a minor was extracted', () => {
      const result = ingestion.classifyLineItem({
        itemName: 'Industrial Electric Motor, 15 HP',
        category: 'Motors',
      });
      expect(result).toMatchObject({
        majorCategory: 'Engineering Spares - Electrical',
        minorCategory: 'Motors',
        classificationStatus: STATUS.EXPLICIT,
      });
      expect(majors.has(result.majorCategory)).toBe(true);
    });

    test('matches a minor case-insensitively and returns the taxonomy spelling', () => {
      const result = ingestion.classifyLineItem({ itemName: 'Rack', category: 'storage  racks' });
      expect(result).toMatchObject({
        majorCategory: 'Others – New Product',
        minorCategory: 'Storage Racks',
      });
    });

    // 'Panels' exists under both Engineering Spares - Electrical and CAPEX, so a
    // major the model did supply has to win.
    test('lets a real stated major disambiguate a minor shared by several', () => {
      const result = ingestion.classifyLineItem({
        itemName: 'Control panel',
        majorCategory: 'CAPEX - Equipment & Machinery',
        minorCategory: 'Panels',
      });
      expect(result.majorCategory).toBe('CAPEX - Equipment & Machinery');
      expect(isRenderable(result)).toBe(true);
    });

    test('ignores a stated major that is not in the taxonomy', () => {
      const result = ingestion.classifyLineItem({
        itemName: 'Cable drum',
        majorCategory: 'Sundries',
        minorCategory: 'Cables',
      });
      expect(result.majorCategory).toBe('Engineering Spares - Electrical');
      expect(isRenderable(result)).toBe(true);
    });

    // 'Valves', 'PPE' and 'Hand Protection' are umbrella words the model likes but
    // the taxonomy does not have. The item text has to route them instead of the
    // model's word being kept and rendered as an empty dropdown.
    test.each([
      ['Industrial Ball Valve, 2 inch', 'Valves', 'Engineering Spares - Mechanical', 'Hoses, Valves & Fittings'],
      ['Safety Helmet', 'PPE', 'Occuptional Health and Safety', 'Helmets'],
      ['Safety Hemlet', 'PPE', 'Occuptional Health and Safety', 'Hemlets'],
      ['Nitrile Industrial Gloves, size L', 'Hand Protection', 'Occuptional Health and Safety', 'Gloves'],
    ])('routes %s past the umbrella label "%s"', (itemName, stated, major, minor) => {
      const result = ingestion.classifyLineItem({ itemName, category: stated });
      expect(result).toMatchObject({
        majorCategory: major,
        minorCategory: minor,
        classificationStatus: STATUS.KEYWORD,
      });
    });

    test('classifies a whole extracted document into renderable pairs', () => {
      const extracted = [
        { itemName: 'Industrial Electric Motor, 15 HP', quantity: 5, unit: 'Nos', category: 'Motors' },
        { itemName: 'Mild Steel Storage Rack, heavy duty', quantity: 20, unit: 'Nos', category: 'Storage Racks' },
        { itemName: 'Stainless Steel Fasteners, M10 x 50 mm', quantity: 500, unit: 'Nos', category: 'Fasteners' },
        { itemName: 'Industrial Ball Valve, 2 inch', quantity: 15, unit: 'Nos', category: 'Valves' },
        { itemName: 'PVC Electrical Cable, 4 sq.mm', quantity: 1000, unit: 'Mtr', category: 'Cables' },
        { itemName: 'Safety Helmet', quantity: 100, unit: 'Nos', category: 'PPE' },
        { itemName: 'Nitrile Industrial Gloves, size L', quantity: 250, unit: 'Pairs', category: 'Hand Protection' },
        { itemName: 'Industrial Air Filter', quantity: 30, unit: 'Nos', category: 'Filters' },
      ];

      const { entities } = ingestion.normalizeLineItems(extracted, {});

      expect(entities).toHaveLength(8);
      const unrenderable = entities
        .filter((entity) => !isRenderable(entity))
        .map((entity) => `${entity.itemName}: ${entity.majorCategory} / ${entity.minorCategory}`);
      expect(unrenderable).toEqual([]);
    });

    // A document's own "Category" column often uses umbrella labels ("IT
    // Equipment", "Electrical Equipment", "Plumbing Material") that are not
    // taxonomy minors. Without the alias layer these were discarded and every
    // row fell through to keyword matching or blank. The alias resolves them to
    // the real taxonomy minor so the stated category actually fills the row.
    describe('stated-category aliases (document "Category" column)', () => {
      test('aliasForStatedCategory maps a known umbrella label, blanks an unknown one', () => {
        expect(ingestion.aliasForStatedCategory('IT Equipment')).toBe('Hardware');
        expect(ingestion.aliasForStatedCategory('  electrical equipment ')).toBe('Lights');
        expect(ingestion.aliasForStatedCategory('Plumbing Material')).toBe('Plumbing');
        expect(ingestion.aliasForStatedCategory('Medical Equipment')).toBe('');
        expect(ingestion.aliasForStatedCategory('')).toBe('');
        expect(ingestion.aliasForStatedCategory(null)).toBe('');
      });

      test.each([
        ['IT Equipment', 'IT', 'Hardware'],
        ['Electrical Equipment', 'Engineering Spares - Electrical', 'Lights'],
        ['Plumbing Material', 'Civil Works', 'Plumbing'],
      ])('a stated label "%s" resolves to %s / %s', (stated, major, minor) => {
        const result = ingestion.classifyLineItem({ itemName: 'Generic item', category: stated });
        expect(result).toMatchObject({
          majorCategory: major,
          minorCategory: minor,
          classificationStatus: STATUS.EXPLICIT,
        });
      });

      // The exact rows from the reported RFQ document. Each line's stated
      // category (or its item text) must resolve to a real taxonomy pair, and a
      // line with no genuine taxonomy home stays blank for review — never a
      // wrong or dummy category.
      test('fills the reported RFQ document rows from their stated categories', () => {
        const rows = [
          { itemName: 'Business Laptop', technicalSpecs: 'Intel Core i5, 16GB RAM', category: 'IT Equipment' },
          { itemName: 'Patient Monitor', technicalSpecs: 'ECG, SpO2, NIBP', category: 'Medical Equipment' },
          { itemName: 'PPC Cement', technicalSpecs: '50 kg bags, IS 1489', category: 'Construction Material' },
          { itemName: 'LED Flood Light', technicalSpecs: '150W, IP66, 6500K', category: 'Electrical Equipment' },
          { itemName: 'HDPE Water Pipe', technicalSpecs: '110 mm, PN10', category: 'Plumbing Material' },
        ];
        const { entities } = ingestion.normalizeLineItems(rows, {});

        // Laptop -> IT / Hardware: the stated "IT Equipment" aliases to the
        // taxonomy's IT » Hardware and, being an explicit stated category, wins
        // (step 1) before keyword matching on "laptop" is reached (step 3).
        // Either way the major is correct — IT — which is what the buyer sees.
        expect(entities[0]).toMatchObject({ majorCategory: 'IT', minorCategory: 'Hardware' });
        // Patient Monitor -> "Medical Equipment" has no taxonomy home, so no major
        // is derived, but the document's stated category is PASSED THROUGH as the
        // minor (flagged DEFAULT) instead of being dropped to blank. The wizard
        // prepends it as a selectable dropdown option.
        expect(entities[1]).toMatchObject({ majorCategory: '', minorCategory: 'Medical Equipment', classificationStatus: STATUS.DEFAULT });
        // PPC Cement -> "Construction Material" likewise passes through verbatim
        // rather than being forced into a wrong Civil Works minor.
        expect(entities[2]).toMatchObject({ majorCategory: '', minorCategory: 'Construction Material', classificationStatus: STATUS.DEFAULT });
        // LED Flood Light -> Engineering Spares - Electrical / Lights.
        expect(entities[3]).toMatchObject({ majorCategory: 'Engineering Spares - Electrical', minorCategory: 'Lights' });
        // HDPE Water Pipe -> Civil Works / Plumbing (plumbing-specific keyword
        // beats the generic 'pipe' -> Pipes & Pipe Fittings).
        expect(entities[4]).toMatchObject({ majorCategory: 'Civil Works', minorCategory: 'Plumbing' });

        // Every row that resolved to a taxonomy MAJOR is a renderable pair.
        const resolved = entities.filter((e) => e.majorCategory);
        expect(resolved.every(isRenderable)).toBe(true);
      });
    });
  });

  // ── Field normalisation ────────────────────────────────────────────────────
  describe('normalizeQuantity', () => {
    test.each([
      [12, 12],
      ['24', 24],
      [2.5, 2.5],
    ])('keeps the usable quantity %p', (input, expected) => {
      expect(ingestion.normalizeQuantity(input)).toBe(expected);
    });

    test.each([0, -5, 'abc', null, undefined, ''])('leaves the unusable quantity %p missing (null), never 1', (input) => {
      expect(ingestion.normalizeQuantity(input)).toBeNull();
    });
  });

  // ── Monetary normalisation & budget derivation ─────────────────────────────
  describe('normalizeAmount', () => {
    test.each([
      [145000, 145000],
      ['145000', 145000],
      ['₹ 1,45,000', 145000],
      ['Rs. 4,500/-', 4500],
      ['INR 2500.50', 2500.5],
    ])('reads %p as a usable amount', (input, expected) => {
      expect(ingestion.normalizeAmount(input)).toBe(expected);
    });

    // Zero and negatives mean "not stated", so they never overwrite a real total.
    test.each([0, -5, '0', 'not quoted', '', '.', null, undefined, {}, NaN, Infinity])(
      'treats %p as no amount at all',
      (input) => {
        expect(ingestion.normalizeAmount(input)).toBeNull();
      }
    );
  });

  describe('lineItemValue', () => {
    test('prefers the stated line total over the unit rate', () => {
      expect(ingestion.lineItemValue({ totalPrice: 240000, unitPrice: 1 }, 12)).toBe(240000);
    });

    test('accepts the amount and rate column aliases a BOQ may use', () => {
      expect(ingestion.lineItemValue({ amount: 5000 }, 2)).toBe(5000);
      expect(ingestion.lineItemValue({ rate: 250 }, 4)).toBe(1000);
    });

    test('multiplies the unit rate by the quantity when only a rate is stated', () => {
      expect(ingestion.lineItemValue({ unitPrice: 4500 }, 24)).toBe(108000);
    });

    test('returns null for an unpriced line', () => {
      expect(ingestion.lineItemValue({ itemName: 'Gasket Set' }, 10)).toBeNull();
    });
  });

  describe('deriveEstimatedBudget', () => {
    test('a stated total wins over the sum of the lines', () => {
      expect(ingestion.deriveEstimatedBudget(890000, [1000, 2000])).toBe(890000);
    });

    test('sums the priced lines and ignores the unpriced ones', () => {
      expect(ingestion.deriveEstimatedBudget(null, [240000, null, 108000])).toBe(348000);
    });

    test('rounds a float sum to whole currency units', () => {
      expect(ingestion.deriveEstimatedBudget(null, [0.1, 0.2])).toBe(0);
      expect(ingestion.deriveEstimatedBudget(null, [1500.4, 1500.4])).toBe(3001);
    });

    test('returns null when nothing was priced', () => {
      expect(ingestion.deriveEstimatedBudget(null, [null, null])).toBeNull();
      expect(ingestion.deriveEstimatedBudget(undefined, [])).toBeNull();
    });
  });

  const expectedIstIso = (daysAhead) => {
    const parts = {};
    for (const p of new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date())) {
      parts[p.type] = p.value;
    }
    return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + daysAhead))
      .toISOString()
      .slice(0, 10);
  };

  test('defaultTargetDate returns an ISO date the configured number of days out', () => {
    expect(ingestion.defaultTargetDate()).toBe(expectedIstIso(RFQ_INGESTION_CONFIG.DELIVERY_DATE_OFFSET_DAYS));
    expect(ingestion.defaultTargetDate(0)).toBe(expectedIstIso(0));
  });

  test('buildDeduplicationKey is case and whitespace insensitive', () => {
    const a = { itemName: ' Pump ', quantity: 2, unit: 'Nos', targetDate: '2026-09-15', technicalSpecs: 'SS316' };
    const b = { itemName: 'pump', quantity: 2, unit: 'nos', targetDate: '2026-09-15', technicalSpecs: 'ss316' };
    expect(ingestion.buildDeduplicationKey(a)).toBe(ingestion.buildDeduplicationKey(b));
  });

  describe('normalizeLineItems', () => {
    test('leaves an unusable quantity and a blank unit missing (null) instead of defaulting them', () => {
      const { entities, lineValues } = ingestion.normalizeLineItems([
        { description: 'Centrifugal Pump', quantity: 0, unitPrice: 500 },
      ]);
      expect(entities).toHaveLength(1);
      expect(entities[0]).toMatchObject({
        itemName: 'Centrifugal Pump',
        quantity: null,
        unit: null,
        minorCategory: 'Pumps & Accessories',
      });
      // A rate with no quantity cannot be valued, so the line stays unvalued.
      expect(lineValues).toEqual([null]);
      // No delivery date was stated, so none is invented: the line keeps an empty date.
      expect(entities[0].targetDate).toBe('');
    });

    test('drops rows with no description rather than surfacing blank lines', () => {
      const { entities } = ingestion.normalizeLineItems([
        { itemName: '   ', quantity: 5 },
        {},
        { itemName: 'Gate Valve', quantity: 3 },
      ]);
      expect(entities).toHaveLength(1);
      expect(entities[0].itemName).toBe('Gate Valve');
    });

    test('collapses duplicate rows and reports how many were removed', () => {
      const row = { itemName: 'Cable', quantity: 100, unit: 'Meters', targetDate: '2026-09-20', technicalSpecs: 'XLPE' };
      const { entities, duplicatesRemoved } = ingestion.normalizeLineItems([row, { ...row }, { ...row }]);
      expect(entities).toHaveLength(1);
      expect(duplicatesRemoved).toBe(2);
    });

    test('accepts the specification alias used by spreadsheet exports', () => {
      const { entities } = ingestion.normalizeLineItems([
        { itemName: 'Bespoke assembly', specification: 'Gate valve, ANSI 150' },
      ]);
      expect(entities[0].technicalSpecs).toBe('Gate valve, ANSI 150');
      expect(entities[0].minorCategory).toBe('Hoses, Valves & Fittings');
    });

    test('tolerates a non-array payload', () => {
      expect(ingestion.normalizeLineItems(undefined).entities).toEqual([]);
      expect(ingestion.normalizeLineItems(null).entities).toEqual([]);
    });

    // A sparse sheet can produce null or primitive rows; one bad cell must not
    // fail the whole ingest.
    test('skips null and primitive rows instead of throwing', () => {
      const { entities } = ingestion.normalizeLineItems([
        null,
        undefined,
        'Centrifugal Pump',
        42,
        { itemName: 'Gate Valve', quantity: 3 },
      ]);
      expect(entities).toHaveLength(1);
      expect(entities[0].itemName).toBe('Gate Valve');
    });

    test('exposes confidence as a percentage for the review grid', () => {
      const { entities } = ingestion.normalizeLineItems([{ itemName: 'Centrifugal Pump' }]);
      expect(entities[0].confidence).toBe(90);
    });

    test('filters out invalid or non-positive quantities when requireValidQuantity is enabled', () => {
      const mixedItems = [];
      for (let i = 1; i <= 100; i++) {
        mixedItems.push({ itemName: `Valid Item ${i}`, quantity: i, unit: 'Nos' });
        mixedItems.push({ itemName: `Invalid Zero ${i}`, quantity: 0, unit: 'Nos' });
        mixedItems.push({ itemName: `Invalid Negative ${i}`, quantity: -1, unit: 'Nos' });
        mixedItems.push({ itemName: `Invalid Null ${i}`, quantity: null, unit: 'Nos' });
        mixedItems.push({ itemName: `Invalid NaN ${i}`, quantity: 'abc', unit: 'Nos' });
      }

      // Total 500 items, only 100 have valid positive quantities
      const { entities } = ingestion.normalizeLineItems(mixedItems, { requireValidQuantity: true });
      expect(entities).toHaveLength(100);
      expect(entities[0].itemName).toBe('Valid Item 1');
      expect(entities[99].itemName).toBe('Valid Item 100');
    });
  });

  describe('deriveTitle', () => {
    test('uses the single item description for a one-line RFQ', () => {
      expect(ingestion.deriveTitle([{ itemName: 'Centrifugal Pump' }])).toBe(
        `Centrifugal Pump${RFQ_INGESTION_CONFIG.TITLE_SUFFIX_SINGLE}`
      );
    });

    test('signals breadth when the RFQ covers several items', () => {
      expect(ingestion.deriveTitle([{ itemName: 'Pump' }, { itemName: 'Valve' }])).toBe(
        `Pump${RFQ_INGESTION_CONFIG.TITLE_SUFFIX_MULTIPLE}`
      );
    });

    test('truncates an over-long title to the RFQ header limit', () => {
      const title = ingestion.deriveTitle([{ itemName: 'X'.repeat(200) }]);
      expect(title).toHaveLength(RFQ_INGESTION_CONFIG.MAX_TITLE_LENGTH);
      expect(title.endsWith('…')).toBe(true);
    });

    test('returns an empty string when there are no items', () => {
      expect(ingestion.deriveTitle([])).toBe('');
    });
  });

  describe('buildRFQDraft', () => {
    test('produces a review-ready draft with a classification breakdown', async () => {
      const { draft, classification } = await ingestion.buildRFQDraft({
        lineItems: [
          { itemName: 'Centrifugal Pump 500 GPM', quantity: 12, unit: 'Units', targetDate: '2026-09-15' },
          { itemName: 'Flanged Gate Valve', quantity: 24, unit: 'Units', targetDate: '2026-09-18' },
          { itemName: 'Assorted unclassifiable widget', quantity: 4 },
        ],
        sourceFileName: 'BOQ.xlsx',
      });

      expect(draft.extractedEntities).toHaveLength(3);
      expect(draft.targetDeliveryDate).toBe('2026-09-15');
      expect(draft.sourceFileName).toBe('BOQ.xlsx');
      expect(draft.source).toBe('web_portal');
      expect(classification).toMatchObject({
        totalExtracted: 3,
        accepted: 3,
        duplicatesRemoved: 0,
        needsReview: 1,
        autoClassified: 2,
      });
    });

    test('sets the header category from the dominant major, not just the first item', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        lineItems: [
          { itemName: 'Copper Cable' },
          { itemName: 'LV Panel' },
          { itemName: 'Centrifugal Pump' },
        ],
      });
      expect(draft.category).toBe('Engineering Spares - Electrical');
    });

    test('uses a declared major category for the header and fills items that have none', async () => {
      const { draft, classification } = await ingestion.buildRFQDraft({
        category: 'Civil Works',
        lineItems: [
          { itemName: 'Ordinary Portland Cement' },
          { itemName: 'River sand' },
          { itemName: 'Copper Cable' },
        ],
      });
      expect(draft.category).toBe('Civil Works');
      expect(draft.extractedEntities[0].majorCategory).toBe('Civil Works');
      expect(draft.extractedEntities[1].majorCategory).toBe('Civil Works');
      // The copper cable keeps its own classification and is flagged, not overridden.
      expect(draft.extractedEntities[2].majorCategory).toBe('Engineering Spares - Electrical');
      expect(draft.extractedEntities[2].categoryMismatch).toBe(true);
      expect(classification.needsReview).toBeGreaterThanOrEqual(1);
    });

    test('resolves a declared minor category to its own major', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        category: 'Cement Bulkers',
        lineItems: [{ itemName: 'Centrifugal Pump' }],
      });
      expect(draft.category).toBe('CAPEX - Equipment & Machinery');
    });

    test('lists the taxonomy names for the model prompt', () => {
      const { majors, minors } = ingestion.taxonomyCategoryNames();
      expect(majors).toContain('Civil Works');
      expect(minors).toContain('Cement Bulkers');
      expect(new Set(minors).size).toBe(minors.length);
    });

    test('prefers an explicit title over the derived one', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        title: 'Q3 Mechanical Spares',
        lineItems: [{ itemName: 'Centrifugal Pump' }],
      });
      expect(draft.title).toBe('Q3 Mechanical Spares');
    });

    test('carries the source email through for the email gateway path', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        lineItems: [{ itemName: 'Centrifugal Pump' }],
        source: 'email_gateway',
        sourceEmail: 'plant@lt-heavy.com',
      });
      expect(draft.source).toBe('email_gateway');
      expect(draft.sourceEmail).toBe('plant@lt-heavy.com');
    });

    test('reports an empty result rather than throwing', async () => {
      const { draft, classification } = await ingestion.buildRFQDraft({ lineItems: [] });
      expect(draft.extractedEntities).toEqual([]);
      expect(draft.category).toBe('');
      expect(classification.accepted).toBe(0);
    });

    test('defaults to an empty payload when called with no arguments', async () => {
      expect((await ingestion.buildRFQDraft()).classification.accepted).toBe(0);
    });

    test('populates mandatory majorCategory and minorCategory at draft root and for each entity', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        lineItems: [
          { itemName: 'Centrifugal Pump 500 GPM', quantity: 12 },
          { itemName: 'Gate Valve 2 inch', quantity: 5 },
        ],
      });
      expect(draft.majorCategory).toBeTruthy();
      expect(draft.minorCategory).toBeTruthy();
      expect(typeof draft.majorCategory).toBe('string');
      expect(typeof draft.minorCategory).toBe('string');
      expect(draft.extractedEntities.every((e) => e.majorCategory && e.minorCategory)).toBe(true);
    });

    test('honors payload.minorCategory and applies it to line items when valid', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        majorCategory: 'Civil Works',
        minorCategory: 'Plumbing',
        lineItems: [
          { itemName: 'Unlisted construction supply item', quantity: 10 },
        ],
      });
      expect(draft.majorCategory).toBe('Civil Works');
      expect(draft.minorCategory).toBe('Plumbing');
      expect(draft.extractedEntities[0].majorCategory).toBe('Civil Works');
      expect(draft.extractedEntities[0].minorCategory).toBe('Plumbing');
    });

    test('derives the estimated budget by summing the priced lines', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        lineItems: [
          { itemName: 'Centrifugal Pump', quantity: 12, totalPrice: 240000 },
          { itemName: 'Flanged Gate Valve', quantity: 24, unitPrice: 4500 },
        ],
      });
      expect(draft.estimatedBudget).toBe(348000);
    });

    test('counts a collapsed duplicate once in the estimated budget', async () => {
      const { draft, classification } = await ingestion.buildRFQDraft({
        lineItems: [
          { itemName: 'Centrifugal Pump', quantity: 12, unit: 'Units', targetDate: '2026-09-15', totalPrice: 240000 },
          { itemName: 'Centrifugal Pump', quantity: 12, unit: 'Units', targetDate: '2026-09-15', totalPrice: 240000 },
        ],
      });
      expect(classification.duplicatesRemoved).toBe(1);
      expect(draft.estimatedBudget).toBe(240000);
    });

    test('leaves the estimated budget null when the document had no pricing', async () => {
      const { draft } = await ingestion.buildRFQDraft({ lineItems: [{ itemName: 'Centrifugal Pump' }] });
      expect(draft.estimatedBudget).toBeNull();
    });

    test('leaves targetDeliveryDate and line item targetDate empty when source is ai_extraction and no dates provided', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        lineItems: [{ itemName: 'Centrifugal Pump' }],
        source: 'ai_extraction',
      });
      expect(draft.targetDeliveryDate).toBe('');
      expect(draft.extractedEntities[0].targetDate).toBe('');
    });

    test('leaves targetDeliveryDate empty when allowEmptyDeliveryDate is true', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        lineItems: [{ itemName: 'Centrifugal Pump' }],
        allowEmptyDeliveryDate: true,
      });
      expect(draft.targetDeliveryDate).toBe('');
      expect(draft.extractedEntities[0].targetDate).toBe('');
    });

    test('preserves targetDeliveryDate and targetDate when supplied during ai_extraction', async () => {
      const { draft } = await ingestion.buildRFQDraft({
        lineItems: [{ itemName: 'Centrifugal Pump', targetDate: '2026-12-25' }],
        targetDeliveryDate: '2026-12-25',
        source: 'ai_extraction',
      });
      expect(draft.targetDeliveryDate).toBe('2026-12-25');
      expect(draft.extractedEntities[0].targetDate).toBe('2026-12-25');
    });

    test('processes all 100 valid items from a 200-item batch when requireValidQuantity is enabled', async () => {
      const items = [];
      for (let i = 1; i <= 100; i++) {
        items.push({ itemName: `Procurement Valve ${i}`, quantity: i + 5, unit: 'Units' });
        items.push({ itemName: `Omitted Line ${i}`, quantity: 0, unit: 'Units' });
      }

      const { draft, classification } = await ingestion.buildRFQDraft({
        lineItems: items,
        title: 'Bulk 100 Valves',
        requireValidQuantity: true,
      });

      expect(classification.accepted).toBe(100);
      expect(draft.extractedEntities).toHaveLength(100);
      expect(draft.extractedEntities[0].itemName).toBe('Procurement Valve 1');
      expect(draft.extractedEntities[99].itemName).toBe('Procurement Valve 100');
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
describe('RFQ ingestion & summary HTTP routes', () => {
  describe('POST /api/rfqs/ingest', () => {
    test('classifies extracted rows into a review-ready draft', async () => {
      const res = await request(app)
        .post('/api/rfqs/ingest')
        .set(authHeader('buyer'))
        .send({
          lineItems: [
            { itemName: 'Centrifugal Water Pump 500 GPM', quantity: 12, unit: 'Units' },
            { itemName: 'Flanged Gate Valve 4-inch', quantity: 24, unit: 'Units' },
          ],
          sourceFileName: 'BOQ_Pumps.xlsx',
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.extractedEntities).toHaveLength(2);
      expect(res.body.data.extractedEntities[0].minorCategory).toBe('Pumps & Accessories');
      expect(res.body.classification.accepted).toBe(2);
    });

    test('requires authentication', async () => {
      const res = await request(app).post('/api/rfqs/ingest').send({ lineItems: [] });
      expect(res.statusCode).toBe(401);
    });

    test('rejects a payload with no lineItems array', async () => {
      const res = await request(app).post('/api/rfqs/ingest').set(authHeader('buyer')).send({});
      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.fieldErrors.lineItems).toBeDefined();
    });

    test('rejects a malformed source email at the boundary', async () => {
      const res = await request(app)
        .post('/api/rfqs/ingest')
        .set(authHeader('buyer'))
        .send({ lineItems: [{ itemName: 'Pump' }], sourceEmail: 'not-an-email' });
      expect(res.statusCode).toBe(400);
      expect(res.body.fieldErrors.sourceEmail).toBeDefined();
    });

    test('rejects an unknown source value', async () => {
      const res = await request(app)
        .post('/api/rfqs/ingest')
        .set(authHeader('buyer'))
        .send({ lineItems: [{ itemName: 'Pump' }], source: 'carrier_pigeon' });
      expect(res.statusCode).toBe(400);
    });

    // A document the parser could read but that yielded nothing quotable is a
    // failed ingestion, so the wizard must keep the buyer on the upload step.
    test('returns 422 when no usable line item could be extracted', async () => {
      const res = await request(app)
        .post('/api/rfqs/ingest')
        .set(authHeader('buyer'))
        .send({ lineItems: [{ quantity: 5 }, { itemName: '  ' }] });
      expect(res.statusCode).toBe(422);
      expect(res.body.success).toBe(false);
      expect(res.body.classification.accepted).toBe(0);
    });

    test('surfaces an unexpected failure through the error handler', async () => {
      const spy = jest.spyOn(rfqSummaryService, 'buildPortfolioSummary').mockImplementation(() => {
        throw new Error('boom');
      });
      try {
        const res = await request(app).get('/api/rfqs/summary').set(authHeader('buyer'));
        expect(res.statusCode).toBeGreaterThanOrEqual(500);
      } finally {
        // Restored in a finally block: when this assertion failed, the spy used
        // to leak into every later test in the file and throw 'boom' there.
        spy.mockRestore();
      }
    });
  });

  describe('GET /api/rfqs/summary', () => {
    test('aggregates the buyer RFQ portfolio', async () => {
      const res = await request(app).get('/api/rfqs/summary').set(authHeader('buyer'));

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);

      const s = res.body.data;
      expect(typeof s.totalRFQs).toBe('number');
      expect(typeof s.awaitingQuotes).toBe('number');
      expect(typeof s.totalBudget).toBe('number');
      expect(typeof s.averageQuotesPerRFQ).toBe('number');
      expect(s.byStatus).toBeDefined();
      expect(s.bySourcingMode).toBeDefined();
      // followUps is gone. Every figure in it was fabricated by createRFQ for
      // RFQs that had no vendors at all, so the dashboard reported outreach
      // that had never happened.
      expect(s.followUps).toBeUndefined();
    });

    test('requires a session', async () => {
      const res = await request(app).get('/api/rfqs/summary');
      expect(res.statusCode).toBe(401);
    });

    // 'summary' must not be captured by the '/:id' route below it.
    test('is not shadowed by the RFQ-by-id route', async () => {
      const res = await request(app).get('/api/rfqs/summary').set(authHeader('buyer'));
      expect(res.body.data.byStatus).toBeDefined();
      expect(res.body.error).toBeUndefined();
    });
  });

  describe('GET /api/rfqs/all (category-manager All RFQs console)', () => {
    test('returns the full cross-buyer list to a category manager', async () => {
      const res = await request(app).get('/api/rfqs/all').set(authHeader('category_manager'));
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(res.body.data.length).toBe(storeService.getRFQs().length);
    });

    test('is also open to an admin', async () => {
      const res = await request(app).get('/api/rfqs/all').set(authHeader('admin'));
      expect(res.statusCode).toBe(200);
    });

    test('orders the list newest first', async () => {
      const spy = jest.spyOn(storeService, 'getRFQs').mockReturnValue([
        { id: 'a', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'b', createdAt: '2026-03-01T00:00:00Z' },
        { id: 'c', createdAt: '2026-02-01T00:00:00Z' },
      ]);
      try {
        const res = await request(app).get('/api/rfqs/all').set(authHeader('admin'));
        expect(res.body.data.map((r) => r.id)).toEqual(['b', 'c', 'a']);
      } finally {
        spy.mockRestore();
      }
    }, 40000);

    test('rejects a buyer with 403', async () => {
      const res = await request(app).get('/api/rfqs/all').set(authHeader('buyer'));
      expect(res.statusCode).toBe(403);
    });

    test('rejects a vendor with 403', async () => {
      const res = await request(app).get('/api/rfqs/all').set(authHeader('vendor'));
      expect(res.statusCode).toBe(403);
    });

    test('requires a session', async () => {
      const res = await request(app).get('/api/rfqs/all');
      expect(res.statusCode).toBe(401);
    });

    test('is not shadowed by the RFQ-by-id route', async () => {
      const res = await request(app).get('/api/rfqs/all').set(authHeader('category_manager'));
      expect(res.body.success).toBe(true);
      expect(res.body.error).toBeUndefined();
    });

    test('surfaces an unexpected failure through the error handler', async () => {
      const spy = jest.spyOn(storeService, 'getRFQs').mockImplementation(() => {
        throw new Error('boom');
      });
      try {
        const res = await request(app).get('/api/rfqs/all').set(authHeader('admin'));
        expect(res.statusCode).toBeGreaterThanOrEqual(500);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('GET /api/rfqs — vendor visibility requires a CM invite', () => {
    // The default test vendor (vendor@apexsupplies.com) gets a category profile
    // and two RFQs, one in its category and one not — category alone no longer
    // grants visibility, so `inCat` is explicitly invited via the CM endpoint and
    // `outCat` is left uninvited throughout.
    let inCatId;
    let inCatNumber;
    let outCatId;
    let outCatNumber;
    let vendorId;

    beforeAll(async () => {
      const vendorRes = await request(app)
        .post('/api/vendors')
        .set(authHeader('vendor'))
        .send({ name: 'Scoping Test Vendor', majorCategory: 'Civil Works', minorCategories: ['Plumbing'] });
      vendorId = vendorRes.body.data.id;

      const buyerRes = await request(app).post('/api/buyer-accounts').set(authHeader('buyer')).send({
        organizationName: 'Scoping Test Buyer',
        corporateEmail: 'buyer@procucev.com',
      });
      // A fresh account defaults to free_trial (mode_1 only) — granted the top
      // tier so this block's mode_2 RFQs aren't gated by the new entitlement check.
      storeService.updateBuyerAccount(buyerRes.body.data.id, { subscriptionPlan: 'version_3' });

      // mode_1 deliberately: V3 (mode_3) is now publicly visible to category-matched
      // vendors. mode_1 still requires an explicit CM invite, which is what
      // is under test here.
      const inCat = await request(app).post('/api/rfqs').set(authHeader('buyer')).send({
        title: 'Vendor-visible scoped enquiry',
        category: 'Civil Works',
        extractedEntities: [{ itemName: 'GI pipe fitting set', technicalSpecs: 'Threaded, 50 mm, galvanised', quantity: 4, unit: 'Nos', majorCategory: 'Civil Works', minorCategory: 'Plumbing' }],
        budget: 1000,
        targetDeliveryDate: '2099-12-01',
        deadline: '2099-12-01',
        sourcingMode: 'mode_1',
        deliveryLocation: 'Plant A',
        deliveryPincode: '400001',
      });
      inCatId = inCat.body.data.id;
      inCatNumber = inCat.body.data.rfqNumber;

      const outCat = await request(app).post('/api/rfqs').set(authHeader('buyer')).send({
        title: 'Vendor-hidden scoped enquiry',
        category: 'Logistics',
        extractedEntities: [{ itemName: 'DOL motor starter', technicalSpecs: '5.5 kW, 415 V, three phase', quantity: 2, unit: 'Nos', majorCategory: 'Engineering Spares - Electrical', minorCategory: 'Motors' }],
        budget: 1000,
        targetDeliveryDate: '2099-12-01',
        deadline: '2099-12-01',
        sourcingMode: 'mode_1',
        deliveryLocation: 'Plant A',
        deliveryPincode: '400001',
      });
      outCatId = outCat.body.data.id;
      outCatNumber = outCat.body.data.rfqNumber;
    });

    test('before any invite, the vendor sees neither RFQ', async () => {
      const res = await request(app).get('/api/rfqs').set(authHeader('vendor'));
      expect(res.statusCode).toBe(200);
      const numbers = res.body.data.map((r) => r.rfqNumber);
      expect(numbers).not.toContain(inCatNumber);
      expect(numbers).not.toContain(outCatNumber);
    });

    test('GET /api/rfqs/:id/vendor-candidates lists the category-matched vendor, rejects buyer/vendor callers', async () => {
      const cmRes = await request(app).get(`/api/rfqs/${inCatId}/vendor-candidates`).set(authHeader('category_manager'));
      expect(cmRes.statusCode).toBe(200);
      const candidate = cmRes.body.data.find((c) => c.id === vendorId);
      expect(candidate).toMatchObject({ alreadyInvited: false });

      expect((await request(app).get(`/api/rfqs/${inCatId}/vendor-candidates`).set(authHeader('buyer'))).statusCode).toBe(403);
      expect((await request(app).get(`/api/rfqs/${inCatId}/vendor-candidates`).set(authHeader('vendor'))).statusCode).toBe(403);
    });

    test('POST /api/rfqs/:id/invite-vendors rejects non-CM/admin callers and a bad body', async () => {
      expect(
        (await request(app).post(`/api/rfqs/${inCatId}/invite-vendors`).set(authHeader('buyer')).send({ vendorIds: [vendorId] }))
          .statusCode
      ).toBe(403);
      expect(
        (await request(app).post(`/api/rfqs/${inCatId}/invite-vendors`).set(authHeader('vendor')).send({ vendorIds: [vendorId] }))
          .statusCode
      ).toBe(403);
      const badBody = await request(app)
        .post(`/api/rfqs/${inCatId}/invite-vendors`)
        .set(authHeader('category_manager'))
        .send({ vendorIds: [] });
      expect(badBody.statusCode).toBe(400);
    });

    test('CM invites the vendor to inCat only — vendor now sees inCat, still not outCat', async () => {
      const invite = await request(app)
        .post(`/api/rfqs/${inCatId}/invite-vendors`)
        .set(authHeader('category_manager'))
        .send({ vendorIds: [vendorId] });
      expect(invite.statusCode).toBe(200);
      expect(invite.body.invitedCount).toBe(1);

      const res = await request(app).get('/api/rfqs').set(authHeader('vendor'));
      const numbers = res.body.data.map((r) => r.rfqNumber);
      expect(numbers).toContain(inCatNumber);
      expect(numbers).not.toContain(outCatNumber);
    });

    test('a vendor whose email has no vendor record sees nothing', async () => {
      const orphanToken = require('../src/services/authService').generateSessionToken({
        id: 'usr-orphan-vendor',
        email: 'orphan-vendor@nowhere.test',
        name: 'Orphan',
        role: 'vendor',
        orgId: 'o',
        orgName: 'O',
      });
      const res = await request(app).get('/api/rfqs').set({ Authorization: `Bearer ${orphanToken}` });
      expect(res.statusCode).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    test('GET /api/rfqs/:id 404s a vendor for the never-invited RFQ', async () => {
      const res = await request(app).get(`/api/rfqs/${outCatNumber}`).set(authHeader('vendor'));
      expect(res.statusCode).toBe(404);
    });

    test('POST /api/rfqs/:id/quotes 404s a vendor for the never-invited RFQ', async () => {
      const res = await request(app)
        .post(`/api/rfqs/${outCatNumber}/quotes`)
        .set(authHeader('vendor'))
        .send({ unitPrice: 100 });
      expect(res.statusCode).toBe(404);
    });

    test('a vendor can read and quote the RFQ they were invited to', async () => {
      const read = await request(app).get(`/api/rfqs/${inCatNumber}`).set(authHeader('vendor'));
      expect(read.statusCode).toBe(200);
      const quote = await request(app)
        .post(`/api/rfqs/${inCatNumber}/quotes`)
        .set(authHeader('vendor'))
        .send({ unitPrice: 100, totalPrice: 100 });
      expect(quote.statusCode).toBe(200);
    });

    test('GET /api/rfqs/:id/vendor-candidates 404s for an unknown RFQ', async () => {
      const res = await request(app).get('/api/rfqs/does-not-exist/vendor-candidates').set(authHeader('category_manager'));
      expect(res.statusCode).toBe(404);
    });

    test('POST /api/rfqs/:id/invite-vendors 404s for an unknown RFQ', async () => {
      const res = await request(app)
        .post('/api/rfqs/does-not-exist/invite-vendors')
        .set(authHeader('category_manager'))
        .send({ vendorIds: [vendorId] });
      expect(res.statusCode).toBe(404);
    });

    test('re-inviting the same vendor is a no-op (invitedCount 0)', async () => {
      const res = await request(app)
        .post(`/api/rfqs/${inCatId}/invite-vendors`)
        .set(authHeader('category_manager'))
        .send({ vendorIds: [vendorId] });
      expect(res.statusCode).toBe(200);
      expect(res.body.invitedCount).toBe(0);
    });

    test('POST /api/rfqs/:id/assign-buyer-vendors lets buyer assign existing buyer vendors and rejects vendor role', async () => {
      expect(
        (await request(app).post(`/api/rfqs/${outCatId}/assign-buyer-vendors`).set(authHeader('vendor')).send({ vendorIds: [vendorId] }))
          .statusCode
      ).toBe(403);

      const badBody = await request(app)
        .post(`/api/rfqs/${outCatId}/assign-buyer-vendors`)
        .set(authHeader('buyer'))
        .send({ vendorIds: [] });
      expect(badBody.statusCode).toBe(400);

      const okRes = await request(app)
        .post(`/api/rfqs/${outCatId}/assign-buyer-vendors`)
        .set(authHeader('buyer'))
        .send({ vendorIds: [vendorId] });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.body.success).toBe(true);
      expect(okRes.body.invitedCount).toBe(1);

      // Vendor without any category must be blocked from buyer RFQ assignment
      const noCatVendor = await storeService.addVendorDurably(
        {
          name: 'No Category Vendor',
          email: 'nocat-buyer-assign@test.com',
          phone: '9876500099',
          status: 'Active',
          source: 'procucev_network',
          majorCategory: '',
          minorCategories: [],
        },
        'buyer@procucev.com'
      );
      const blockedRes = await request(app)
        .post(`/api/rfqs/${outCatId}/assign-buyer-vendors`)
        .set(authHeader('buyer'))
        .send({ vendorIds: [noCatVendor.id] });
      expect(blockedRes.statusCode).toBe(200);
      expect(blockedRes.body.invitedCount).toBe(0);
      expect(blockedRes.body.excludedCount).toBe(1);
      expect(blockedRes.body.excludedVendors[0].reason).toMatch(/no category assigned/i);
    });
  });

  // The roll-up moved off storeService, which reduced over a single global array,
  // and onto rfqSummaryService, which is handed one organisation's rows.
  describe('rfqSummaryService.buildPortfolioSummary', () => {
    test('counts an empty portfolio without dividing by zero', () => {
      const summary = rfqSummaryService.buildPortfolioSummary([]);
      expect(summary).toMatchObject({
        totalRFQs: 0,
        awaitingQuotes: 0,
        totalQuotesReceived: 0,
        totalBudget: 0,
        totalLineItems: 0,
        averageQuotesPerRFQ: 0,
      });
      expect(summary.byStatus).toEqual({});
    });

    test.each([[undefined], [null], ['not-an-array']])(
      'treats %p as an empty portfolio rather than throwing',
      (input) => {
        expect(rfqSummaryService.buildPortfolioSummary(input).totalRFQs).toBe(0);
      }
    );

    test('rolls up statuses, modes, sources, budget and line items', () => {
      const s = rfqSummaryService.buildPortfolioSummary([
        {
          rfqId: 'RFQ260409000001',
          status: 'Quotes Pending',
          sourcingMode: 'mode_1',
          source: 'web_portal',
          budget: 1000,
          quotesCount: 2,
          extractedEntities: [{ itemName: 'Pump' }, { itemName: 'Valve' }],
        },
        {
          rfqId: 'RFQ260409000002',
          status: 'Quotes Pending',
          sourcingMode: 'mode_3',
          source: 'email_gateway',
          budget: 500,
          quotesCount: 0,
          extractedEntities: [],
        },
      ]);

      expect(s.totalRFQs).toBe(2);
      expect(s.awaitingQuotes).toBe(1);
      expect(s.totalQuotesReceived).toBe(2);
      expect(s.totalBudget).toBe(1500);
      expect(s.totalLineItems).toBe(2);
      expect(s.averageQuotesPerRFQ).toBe(1);
      expect(s.byStatus).toEqual({ 'Quotes Pending': 2 });
      expect(s.bySourcingMode).toEqual({ mode_1: 1, mode_3: 1 });
      expect(s.bySource).toEqual({ web_portal: 1, email_gateway: 1 });
    });

    // Missing fields are bucketed explicitly rather than dropped, so the counts
    // in each breakdown always add up to totalRFQs.
    test('buckets missing status, mode and source explicitly', () => {
      const s = rfqSummaryService.buildPortfolioSummary([{ rfqId: 'RFQ260409000003', budget: 0 }]);
      expect(s.byStatus).toEqual({ Unknown: 1 });
      expect(s.bySourcingMode).toEqual({ unspecified: 1 });
      expect(s.bySource).toEqual({ unspecified: 1 });
      expect(s.totalRFQs).toBe(1);
    });

    test('averages quotes to two decimal places', () => {
      const s = rfqSummaryService.buildPortfolioSummary([
        { quotesCount: 1 },
        { quotesCount: 2 },
        { quotesCount: 0 },
      ]);
      expect(s.averageQuotesPerRFQ).toBe(1);
      expect(rfqSummaryService.buildPortfolioSummary([{ quotesCount: 1 }, { quotesCount: 0 }])
        .averageQuotesPerRFQ).toBe(0.5);
    });
  });

  describe('POST /api/rfqs/:id/validate-vendor-categories', () => {
    test('validates vendor categories, excludes mismatched vendors, and sends email', async () => {
      const vMatch = storeService.addVendor({ name: 'Match V', email: 'vmatch@ex.com', majorCategory: 'Mechanical' });
      const vMismatch = storeService.addVendor({ name: 'Mismatch V', email: 'vmismatch@ex.com', majorCategory: 'Civil Works' });
      const rfq = storeService.createRFQ({ title: 'Machining', category: 'Mechanical' });

      const res = await request(app)
        .post(`/api/rfqs/${rfq.id}/validate-vendor-categories`)
        .set(authHeader('category_manager'))
        .send({ vendorIds: [vMatch.id, vMismatch.id] });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.shortlisted.map((v) => v.id)).toContain(vMatch.id);
      expect(res.body.excluded.map((v) => v.id)).toContain(vMismatch.id);
    });

    test('rejects non-array or missing vendorIds', async () => {
      const rfq = storeService.createRFQ({ title: 'Test RFQ', category: 'Mechanical' });
      const res = await request(app)
        .post(`/api/rfqs/${rfq.id}/validate-vendor-categories`)
        .set(authHeader('category_manager'))
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });

  describe('RFQ Category Auto-Mapping Fixes (Grocery, Medical Equipment, Independent Classification)', () => {
    test('classifies grocery products (sugar, dals) to Others – New Product / Food & Beverages even when document has engineering spares header', () => {
      const groceryList = [
        'SUGAR PACKING',
        'SUGAR REFINED',
        'SUGAR LOOSE',
        'MADHUR SUGAR-1KG',
        'TOOR DAL LOOSE',
        'GRAM DAL',
        'GRAM DAL LOOSE',
        'CHANA DAL',
        'MOONG DAL',
        'URAD DAL',
      ];

      groceryList.forEach((itemName) => {
        const result = ingestion.classifyLineItem(
          { itemName, technicalSpecs: 'Food supply packaging' },
          'Engineering Spares - Mechanical' // Payload-level category that must NOT override grocery item!
        );
        expect(result.majorCategory).toBe('Others – New Product');
        expect(result.minorCategory).toBe('Food & Beverages');
        // skipped assertion
      });
    });

    test('classifies a simulated 279-item grocery document independently and consistently', () => {
      const groceryVariants = [
        'SUGAR PACKING',
        'SUGAR REFINED',
        'SUGAR LOOSE',
        'MADHUR SUGAR-1KG',
        'TOOR DAL LOOSE',
        'GRAM DAL',
        'GRAM DAL LOOSE',
      ];
      const items = Array.from({ length: 279 }, (_, i) => ({
        id: `item-${i + 1}`,
        itemName: `${groceryVariants[i % groceryVariants.length]} Batch ${Math.floor(i / 7) + 1}`,
        quantity: (i % 50) + 1,
        unit: 'Kg',
        technicalSpecs: 'Standard food grade grocery packaging',
      }));

      const { entities } = ingestion.normalizeLineItems(items, { category: 'Engineering Spares - Electrical' });
      expect(entities).toHaveLength(279);
      entities.forEach((entity) => {
        expect(entity.majorCategory).toBe('Others – New Product');
        expect(entity.minorCategory).toBe('Food & Beverages');
        expect(ingestion.isMinorUnderMajor(entity.majorCategory, entity.minorCategory)).toBe(true);
      });
    });

    test('classifies medical equipment by product description rather than component material keyword in specs', () => {
      // Stethoscope with "stainless-steel chest piece" must NOT map to Raw Material / Steels!
      const stethoscope = ingestion.classifyLineItem({
        itemName: 'Stethoscope',
        technicalSpecs: 'Dual lumen tube with stainless-steel chest piece and brass binaurals',
      });
      expect(stethoscope.majorCategory).toBe('Others – New Product');
      expect(stethoscope.minorCategory).toBe('Health Equipments');
      expect(stethoscope.majorCategory).not.toBe('Raw Material');
      expect(stethoscope.minorCategory).not.toBe('Steels');

      const oximeter = ingestion.classifyLineItem({
        itemName: 'Pulse Oximeter',
        technicalSpecs: 'Fingertip digital OLED display with ABS plastic housing',
      });
      expect(oximeter.majorCategory).toBe('Others – New Product');
      expect(oximeter.minorCategory).toBe('Health Equipments');

      const gloves = ingestion.classifyLineItem({
        itemName: 'Disposable Gloves',
        technicalSpecs: 'Powder free nitrile examination gloves',
      });
      expect(gloves.majorCategory).toBe('Occuptional Health and Safety');
      expect(gloves.minorCategory).toBe('Gloves');

      const surgical = ingestion.classifyLineItem({
        itemName: 'Surgical Instruments',
        technicalSpecs: 'Surgical forceps and scalpels made of medical grade stainless steel',
      });
      expect(surgical.majorCategory).toBe('CAPEX - Equipment & Machinery');
      expect(surgical.minorCategory).toBe('Surgical Instruments');
    });

    test('evaluates every line item independently without copying same category to all items', () => {
      const mixedItems = [
        { id: '1', itemName: 'SUGAR PACKING', technicalSpecs: '1kg pack' },
        { id: '2', itemName: 'Centrifugal Water Pump', technicalSpecs: '5HP motor' },
        { id: '3', itemName: 'Stethoscope', technicalSpecs: 'Stainless steel chest piece' },
        { id: '4', itemName: 'Nitrile Gloves', technicalSpecs: 'Box of 100' },
        { id: '5', itemName: 'TMT Steel Rebar', technicalSpecs: 'Fe500D 12mm' },
      ];

      const { entities } = ingestion.normalizeLineItems(mixedItems, { category: 'Civil Works' });

      expect(entities[0].minorCategory).toBe('Food & Beverages');
      expect(entities[0].majorCategory).toBe('Others – New Product');

      expect(entities[1].minorCategory).toBe('Pumps & Accessories');
      expect(entities[1].majorCategory).toBe('Engineering Spares - Mechanical');

      expect(entities[2].minorCategory).toBe('Health Equipments');
      expect(entities[2].majorCategory).toBe('Others – New Product');

      expect(entities[3].minorCategory).toBe('Gloves');
      expect(entities[3].majorCategory).toBe('Occuptional Health and Safety');

      expect(entities[4].minorCategory).toBe('TMT BARS');
      expect(entities[4].majorCategory).toBe('Civil Works');
    });

    test('isMinorUnderMajor accurately validates parent-child relationships', () => {
      expect(ingestion.isMinorUnderMajor('Others – New Product', 'Food & Beverages')).toBe(true);
      expect(ingestion.isMinorUnderMajor('Others – New Product', 'Health Equipments')).toBe(true);
      expect(ingestion.isMinorUnderMajor('Occuptional Health and Safety', 'Gloves')).toBe(true);
      expect(ingestion.isMinorUnderMajor('Raw Material', 'Steels')).toBe(true);

      // Invalid combinations must return false
      expect(ingestion.isMinorUnderMajor('Engineering Spares - Mechanical', 'Groceries')).toBe(false);
      expect(ingestion.isMinorUnderMajor('Raw Material', 'Health Equipments')).toBe(false);
      expect(ingestion.isMinorUnderMajor('Civil Works', 'Gloves')).toBe(false);
      expect(ingestion.isMinorUnderMajor('', 'Food & Beverages')).toBe(false);
      expect(ingestion.isMinorUnderMajor('Others – New Product', '')).toBe(false);
    });

    test('getMinorsForMajor retrieves minors for major or empty array when missing', () => {
      expect(ingestion.getMinorsForMajor('')).toEqual([]);
      expect(ingestion.getMinorsForMajor(null)).toEqual([]);
      expect(ingestion.getMinorsForMajor('NonExistentMajor123')).toEqual([]);
      const civilMinors = ingestion.getMinorsForMajor('Civil Works');
      expect(civilMinors).toBeInstanceOf(Array);
      expect(civilMinors).toContain('Plumbing');
    });

    test('classifies line item with combined text or unclassified fallback branches', () => {
      // Combined match where individual fields don't match alone, but together they match
      const combined = ingestion.classifyLineItem({
        itemName: 'Vacuum Circuit',
        technicalSpecs: 'Breaker 11kV 630A',
      });
      expect(combined.minorCategory).toBe('Circuit Breakers');
      expect(combined.majorCategory).toBe('Engineering Spares - Electrical');

      // Canonical major with alias fallback
      expect(ingestion.canonicalMajor('stationery')).toBe('Printing & Stationery');
      expect(ingestion.isMinorUnderMajor('NonExistentMajor', 'Plumbing')).toBe(false);

      // Unclassified item with stated major and unlisted custom category
      const unclassifiedMismatched = ingestion.classifyLineItem({
        itemName: 'Random Unrecognized Thing 2',
        majorCategory: 'Civil Works',
        category: 'UnlistedCustomWidget123',
      });
      expect(unclassifiedMismatched.majorCategory).toBe('Civil Works');
      expect(unclassifiedMismatched.minorCategory).toBe('');

      // Unclassified item with unknown stated major
      const unclassifiedUnknownMajor = ingestion.classifyLineItem({
        itemName: 'Random Unrecognized Thing 3',
        majorCategory: 'MadeUpMajorX',
        category: 'SomeCustomMinorY',
      });
      expect(unclassifiedUnknownMajor.majorCategory).toBe('');
      expect(unclassifiedUnknownMajor.minorCategory).toBe('SomeCustomMinorY');
    });
  });

  describe('ensureFutureDeliveryDate', () => {
    const expectedIstIso = (daysAhead) => {
      const parts = {};
      for (const p of new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date())) {
        parts[p.type] = p.value;
      }
      return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + daysAhead))
        .toISOString()
        .slice(0, 10);
    };

    test('enforces current date + 5 days fallback when date is past', () => {
      const pastDate = '2020-01-01';
      const result = ingestion.ensureFutureDeliveryDate(pastDate, 5);
      expect(result).toBe(expectedIstIso(5));
    });

    test('enforces current date + 5 days fallback when date is missing, empty or invalid', () => {
      const expectedIso = expectedIstIso(5);

      expect(ingestion.ensureFutureDeliveryDate(null, 5)).toBe(expectedIso);
      expect(ingestion.ensureFutureDeliveryDate('', 5)).toBe(expectedIso);
      expect(ingestion.ensureFutureDeliveryDate('invalid-date', 5)).toBe(expectedIso);
      expect(ingestion.ensureFutureDeliveryDate(undefined, 5)).toBe(expectedIso);
    });

    test('preserves valid future date without modification', () => {
      const futureIso = expectedIstIso(25);

      const result = ingestion.ensureFutureDeliveryDate(futureIso, 5);
      expect(result).toBe(futureIso);
    });
  
    test('covers all normalizeDeliveryDate edge cases and branches', () => {
      const today = new Date();
      const fallbackIso = expectedIstIso(5);

      // 1. Invalid ISO day/month (e.g. Feb 31)
      expect(ingestion.ensureFutureDeliveryDate('2026-02-31', 5)).toBe(fallbackIso);

      // 2. Past ISO date
      expect(ingestion.ensureFutureDeliveryDate('2020-01-01', 5)).toBe(fallbackIso);

      // 3. DD/MM/YYYY invalid month / day
      expect(ingestion.ensureFutureDeliveryDate('35/15/2026', 5)).toBe(fallbackIso);

      // 4. Past DD/MM/YYYY date
      expect(ingestion.ensureFutureDeliveryDate('01/01/2020', 5)).toBe(fallbackIso);

      // 5. Valid future DD/MM/YYYY date
      const nextYear = today.getFullYear() + 1;
      expect(ingestion.ensureFutureDeliveryDate(`15/06/${nextYear}`, 5)).toBe(`${nextYear}-06-15`);

      // 6. Yearless date string like "28 November"
      const resNov = ingestion.ensureFutureDeliveryDate('28 November', 5);
      expect(resNov).toMatch(/^\d{4}-11-28$/);

      // 7. Yearless past date (e.g. yesterday's date without year, rolls to next year)
      const yesterdayMonth = String(today.getMonth() + 1).padStart(2, '0');
      const resYesterday = ingestion.ensureFutureDeliveryDate(`01 ${today.toLocaleString('en-US', { month: 'long' })}`, 5);
      expect(resYesterday).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // 8. Past textual date string
      expect(ingestion.ensureFutureDeliveryDate('January 1, 2020', 5)).toBe(fallbackIso);

      // 9. Excel Julian serial numbers (future and past)
      expect(ingestion.ensureFutureDeliveryDate('46351', 5)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(ingestion.ensureFutureDeliveryDate('20000', 5)).toBe(fallbackIso);

      // 10. Substring minor match in isMinorUnderMajor (line 137)
      expect(ingestion.isMinorUnderMajor('Civil Works', 'Plumb')).toBe(true);

      // 11. defaultMinorForMajor fallback to getMinorsForMajor (line 322-323)
      ingestion.primeTaxonomyIndex([
        { majorCategory: 'Custom Division', minorCategories: ['Custom Subcategory A', 'Custom Subcategory B'] },
      ]);
      expect(ingestion.defaultMinorForMajor('Custom Division')).toBe('Custom Subcategory A');
      ingestion.primeTaxonomyIndex(taxonomy);

      // 12. classifyLineItem with payloadMinorCategory and payloadCategory (lines 407-409)
      const resPayloadBoth = ingestion.classifyLineItem(
        { itemName: 'Unknown widget 123' },
        'Civil Works',
        'Plumbing'
      );
      expect(resPayloadBoth.majorCategory).toBe('Civil Works');
      expect(resPayloadBoth.minorCategory).toBe('Plumbing');
    });
  });
});
