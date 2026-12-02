const ingestion = require('../src/services/rfqIngestionService');
const gemini = require('../src/services/geminiService');
const { RFQ_CATEGORY_CLASSIFICATION } = require('../src/config/constants');
const { CATEGORY_TAXONOMY_FIXTURE: taxonomy } = require('./fixtures/categoryTaxonomy');

const { STATUS, CONFIDENCE } = RFQ_CATEGORY_CLASSIFICATION;

const LENOVO_PAYLOAD = {
  lineItems: [
    { id: 'manual-item-1', itemName: 'Lenovo', quantity: 10, unit: 'Nos', targetDate: '', technicalSpecs: 'L480' },
  ],
};

/** A classifier stub that answers every prompt with the given items. */
const answering = (items) => jest.fn().mockResolvedValue({ items });

beforeEach(() => {
  ingestion.primeTaxonomyIndex(taxonomy);
  ingestion.resetAiClassificationCache();
});

afterEach(() => {
  ingestion.resetTaxonomyIndex();
  jest.restoreAllMocks();
});

describe('AI classification fallback for unmatched line items', () => {
  test('classifies "Lenovo" + "L480" as IT / Laptop', async () => {
    const aiClassifier = answering([{ index: 1, majorCategory: 'IT', minorCategory: 'Laptop', confidence: 0.92 }]);
    const { draft, classification } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });

    const [item] = draft.extractedEntities;
    expect(item).toMatchObject({
      majorCategory: 'IT',
      minorCategory: 'Laptop',
      category: 'Laptop',
      classificationStatus: STATUS.AI,
      categoryConfidence: CONFIDENCE.AI_MAX,
      confidence: 80,
    });
    expect(draft.majorCategory).toBe('IT');
    expect(draft.minorCategory).toBe('Laptop');
    expect(classification).toMatchObject({ needsReview: 0, autoClassified: 1 });

    const prompt = aiClassifier.mock.calls[0][0];
    expect(prompt).toContain('item: "Lenovo" | specs: "L480"');
    expect(prompt).toMatch(/- IT: .*Laptop/);
  });

  test.each([
    ['a bare object', { index: 1, majorCategory: 'IT', minorCategory: 'Laptop', confidence: 0.9 }],
    ['a bare array', [{ index: 1, majorCategory: 'IT', minorCategory: 'Laptop', confidence: 0.9 }]],
    ['items as an object', { items: { index: 1, majorCategory: 'IT', minorCategory: 'Laptop', confidence: 0.9 } }],
  ])('accepts the model answering with %s', async (_shape, reply) => {
    const aiClassifier = jest.fn().mockResolvedValue(reply);
    const { draft } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });
    expect(draft.extractedEntities[0]).toMatchObject({ majorCategory: 'IT', minorCategory: 'Laptop', classificationStatus: STATUS.AI });
  });

  test('does not call the model for items a keyword already classifies', async () => {
    const aiClassifier = answering([]);
    const { draft } = await ingestion.buildRFQDraft(
      { lineItems: [{ itemName: 'Lenovo - Laptop', quantity: 10, technicalSpecs: 'L480' }] },
      { aiClassifier }
    );
    expect(aiClassifier).not.toHaveBeenCalled();
    expect(draft.extractedEntities[0]).toMatchObject({
      majorCategory: 'IT',
      minorCategory: 'Laptop',
      classificationStatus: STATUS.KEYWORD,
    });
  });

  test('rejects an invented category and leaves the item for review without a guessed minor', async () => {
    const aiClassifier = answering([{ index: 1, majorCategory: 'Computers', minorCategory: 'Notebooks', confidence: 0.99 }]);
    const { draft, classification } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });

    const [item] = draft.extractedEntities;
    expect(item.classificationStatus).toBe(STATUS.DEFAULT);
    expect(item.majorCategory).toBe('Others – New Product');
    expect(item.minorCategory).toBe('');
    expect(draft.minorCategory).toBe('');
    expect(classification.needsReview).toBe(1);
  });

  test('keeps a valid major but blanks a minor that is not under it, and flags review', async () => {
    const aiClassifier = answering([{ index: 1, majorCategory: 'IT', minorCategory: 'Bearings', confidence: 0.9 }]);
    const { draft, classification } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });

    const [item] = draft.extractedEntities;
    expect(item.majorCategory).toBe('IT');
    expect(item.classificationStatus).toBe(STATUS.AI);
    expect(item.categoryConfidence).toBeLessThan(CONFIDENCE.AI_REVIEW_THRESHOLD);
    expect(classification.needsReview).toBe(1);
  });

  test('flags a low-confidence answer for review', async () => {
    const aiClassifier = answering([{ index: 1, majorCategory: 'IT', minorCategory: 'Hardware', confidence: 0.4 }]);
    const { draft, classification } = await ingestion.buildRFQDraft(
      { lineItems: [{ itemName: 'Lenovo', quantity: 2 }] },
      { aiClassifier }
    );
    expect(draft.extractedEntities[0]).toMatchObject({ majorCategory: 'IT', minorCategory: 'Hardware' });
    expect(classification.needsReview).toBe(1);
  });

  test('falls back cleanly when the model throws', async () => {
    const aiClassifier = jest.fn().mockRejectedValue(new Error('503 overloaded'));
    const { draft } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });
    expect(draft.extractedEntities[0].classificationStatus).toBe(STATUS.DEFAULT);
    expect(draft.extractedEntities[0].minorCategory).toBe('');
  });

  test('falls back cleanly when the model times out', async () => {
    jest.useFakeTimers();
    try {
      const aiClassifier = jest.fn(() => new Promise(() => {}));
      const pending = ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });
      await jest.advanceTimersByTimeAsync(RFQ_CATEGORY_CLASSIFICATION.AI_CLASSIFICATION.TIMEOUT_MS + 1);
      const { draft } = await pending;
      expect(draft.extractedEntities[0].classificationStatus).toBe(STATUS.DEFAULT);
    } finally {
      jest.useRealTimers();
    }
  });

  test('caches answers so a repeated item does not call the model again', async () => {
    const aiClassifier = answering([{ index: 1, majorCategory: 'IT', minorCategory: 'Laptop', confidence: 0.9 }]);
    await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });
    const { draft } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });
    expect(aiClassifier).toHaveBeenCalledTimes(1);
    expect(draft.extractedEntities[0].minorCategory).toBe('Laptop');
  });

  test('sends a repeated text once and applies the answer to every row', async () => {
    const aiClassifier = answering([{ index: 1, majorCategory: 'IT', minorCategory: 'Laptop', confidence: 0.9 }]);
    const { draft } = await ingestion.buildRFQDraft(
      {
        lineItems: [
          { itemName: 'Lenovo', technicalSpecs: 'L480', quantity: 1, targetDate: '2027-01-01' },
          { itemName: 'Lenovo', technicalSpecs: 'L480', quantity: 1, targetDate: '2027-02-01' },
        ],
      },
      { aiClassifier }
    );
    expect(aiClassifier.mock.calls[0][0].match(/item: "Lenovo"/g)).toHaveLength(1);
    draft.extractedEntities.forEach((e) => expect(e.minorCategory).toBe('Laptop'));
  });

  test('can be switched off per call and by RFQ_AI_CLASSIFICATION=false', async () => {
    const aiClassifier = answering([{ index: 1, majorCategory: 'IT', minorCategory: 'Laptop' }]);
    await ingestion.buildRFQDraft({ ...LENOVO_PAYLOAD, aiClassification: false }, { aiClassifier });

    const previous = process.env.RFQ_AI_CLASSIFICATION;
    process.env.RFQ_AI_CLASSIFICATION = 'false';
    try {
      await ingestion.buildRFQDraft(LENOVO_PAYLOAD, { aiClassifier });
    } finally {
      if (previous === undefined) delete process.env.RFQ_AI_CLASSIFICATION;
      else process.env.RFQ_AI_CLASSIFICATION = previous;
    }
    expect(aiClassifier).not.toHaveBeenCalled();
  });

  test('default classifier skips the model when Gemini is not configured', async () => {
    jest.spyOn(gemini, 'isConfigured').mockReturnValue(false);
    const generate = jest.spyOn(gemini, 'generateJson');
    const { draft } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD);
    expect(generate).not.toHaveBeenCalled();
    expect(draft.extractedEntities[0].classificationStatus).toBe(STATUS.DEFAULT);
  });

  test('default classifier uses Gemini generateJson when configured', async () => {
    jest.spyOn(gemini, 'isConfigured').mockReturnValue(true);
    const generate = jest.spyOn(gemini, 'generateJson').mockResolvedValue({
      status: 'SUCCESS',
      data: { items: [{ index: 1, majorCategory: 'IT', minorCategory: 'Laptop', confidence: 0.9 }] },
    });
    const { draft } = await ingestion.buildRFQDraft(LENOVO_PAYLOAD);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ label: 'rfq line item classification' }));
    expect(draft.extractedEntities[0].minorCategory).toBe('Laptop');
  });

  test('normalises Reams to the canonical Ream unit', async () => {
    const { draft } = await ingestion.buildRFQDraft(
      { lineItems: [{ itemName: 'A4 Copier Paper', technicalSpecs: '75 GSM', quantity: 200, unit: 'Reams' }] },
      { aiClassification: false }
    );
    expect(draft.extractedEntities[0].unit).toBe('Ream');
  });

  describe('validateAiClassification', () => {
    test('normalises spelling and percentage confidence', () => {
      expect(ingestion.validateAiClassification({ majorCategory: 'it', minorCategory: 'laptop', confidence: 75 }))
        .toEqual({ major: 'IT', minor: 'Laptop', confidence: 0.75 });
    });

    test('returns null for missing or unknown majors', () => {
      expect(ingestion.validateAiClassification(null)).toBeNull();
      expect(ingestion.validateAiClassification({ majorCategory: null, minorCategory: null })).toBeNull();
      expect(ingestion.validateAiClassification({ majorCategory: 'Gadgets', minorCategory: 'Laptop' })).toBeNull();
    });
  });
});
