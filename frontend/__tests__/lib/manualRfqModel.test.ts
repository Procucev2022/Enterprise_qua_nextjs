// ==============================================================================
// MANUAL RFQ ENTRY MODEL
// ==============================================================================
// These assert the two rules that caused real defects: a blank row must stay
// blank rather than carrying plausible-looking defaults, and the payload must
// never contain an RFQ number, because the server allocates it.
// ==============================================================================

import {
  MANUAL_ENTRY_CONFIDENCE,
  addManualRFQLineItem,
  createEmptyManualRFQForm,
  createEmptyManualRFQLineItem,
  fromExtractedEntity,
  isManualRFQLineItemComplete,
  isPastDateString,
  removeManualRFQLineItem,
  toExtractedEntity,
  toRFQCreatePayload,
  updateManualRFQLineItem,
  validateManualRFQForm,
  validateManualRFQLineItem,
} from '@/lib/manualRfqModel';
import { UI_STRINGS } from '@/lib/uiStrings';
import { CATEGORY_TAXONOMY_FIXTURE as categoriesData } from '../../test-fixtures/categoryTaxonomy';
import type { ExtractedEntity, ManualRFQForm, ManualRFQLineItem } from '@/lib/types';

const MANUAL = UI_STRINGS.manualRfq;

// A hardcoded literal here ('2026-09-30') is a time bomb: validation rejects
// any targetDate earlier than today, so a fixed past-looking date starts
// failing the instant the real calendar date passes it. Computed once per
// test run instead, always valid.
const A_FUTURE_DATE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function completeItem(overrides: Partial<ManualRFQLineItem> = {}): ManualRFQLineItem {
  return {
    ...createEmptyManualRFQLineItem(),
    itemName: 'Centrifugal Water Pump',
    technicalSpecs: 'SS316 impeller',
    quantity: 12,
    unit: 'Nos',
    targetDate: A_FUTURE_DATE,
    majorCategory: 'Engineering Spares - Mechanical',
    minorCategory: 'Pumps & Accessories',
    ...overrides,
  };
}

function completeForm(overrides: Partial<ManualRFQForm> = {}): ManualRFQForm {
  return {
    ...createEmptyManualRFQForm(),
    title: 'Mechanical Spares Procurement',
    majorCategory: 'Engineering Spares - Mechanical',
    estimatedBudget: 348000,
    targetDeliveryDate: A_FUTURE_DATE,
    deliveryLocation: 'Navi Mumbai Plant, Gate 3',
    deliveryPincode: '400701',
    sourcingMode: 'mode_1',
    lineItems: [completeItem()],
    ...overrides,
  };
}

describe('createEmptyManualRFQLineItem', () => {
  // Defaults used to be pre-filled — quantity 1, unit Nos, a target date and the
  // first taxonomy pair — which read as answers the buyer had given.
  it('leaves every field genuinely unanswered', () => {
    const item = createEmptyManualRFQLineItem();

    expect(item.itemName).toBe('');
    expect(item.technicalSpecs).toBe('');
    expect(item.unit).toBe('');
    expect(item.targetDate).toBe('');
    expect(item.majorCategory).toBe('');
    expect(item.minorCategory).toBe('');
  });

  // Null rather than 0: a zero is indistinguishable from a buyer who meant zero,
  // and zero is exactly what got dispatched to vendors unnoticed.
  it('starts the quantity as null rather than zero', () => {
    expect(createEmptyManualRFQLineItem().quantity).toBeNull();
  });

  it('gives each row a distinct id even within the same millisecond', () => {
    const ids = Array.from({ length: 50 }, () => createEmptyManualRFQLineItem().id);
    expect(new Set(ids).size).toBe(50);
  });
});

describe('createEmptyManualRFQForm', () => {
  it('opens with exactly one empty row to key into', () => {
    const form = createEmptyManualRFQForm();
    expect(form.lineItems).toHaveLength(1);
    expect(form.lineItems[0].itemName).toBe('');
  });

  it('leaves the budget unanswered rather than zero', () => {
    expect(createEmptyManualRFQForm().estimatedBudget).toBeNull();
  });

  it('leaves the sourcing mode unchosen and carries no attachments', () => {
    const form = createEmptyManualRFQForm();
    expect(form.sourcingMode).toBeNull();
    expect(form.attachments).toEqual([]);
  });
});

describe('validateManualRFQLineItem', () => {
  it('accepts a complete row', () => {
    expect(validateManualRFQLineItem(completeItem())).toEqual({});
    expect(isManualRFQLineItemComplete(completeItem())).toBe(true);
  });

  it('reports every blank field at once', () => {
    const errors = validateManualRFQLineItem(createEmptyManualRFQLineItem());

    expect(errors.itemName).toBe(MANUAL.itemNameRequired);
    expect(errors.quantity).toBe(MANUAL.quantityRequired);
    expect(errors.unit).toBe(MANUAL.unitRequired);
    expect(errors.technicalSpecs).toBe(MANUAL.specsRequired);
    // A major category is mandatory. Its minor cannot be chosen until a major is, so the
    // major error stands in for the pair and the minor is not reported separately.
    expect(errors.majorCategory).toBe(MANUAL.majorCategoryRequired);
    expect(errors.minorCategory).toBeUndefined();
  });

  it('rejects a row with no category set', () => {
    const blank = completeItem({ majorCategory: '', minorCategory: '' });
    expect(validateManualRFQLineItem(blank).majorCategory).toBe(MANUAL.majorCategoryRequired);
    expect(isManualRFQLineItemComplete(blank)).toBe(false);
  });

  it('requires a minor category under a real major category', () => {
    expect(validateManualRFQLineItem(completeItem({ minorCategory: '' })).minorCategory).toBe(
      MANUAL.minorCategoryRequired
    );
  });

  it('rejects a minor category that is not under the chosen major category', () => {
    expect(
      validateManualRFQLineItem(completeItem({ minorCategory: 'Not A Minor Category' })).minorCategory
    ).toBe(MANUAL.minorCategoryNotUnderMajor);
  });

  it('accepts All Categories without a minor category, and refuses a minor under it', () => {
    expect(validateManualRFQLineItem(completeItem({ majorCategory: 'All Categories', minorCategory: '' }))).toEqual({});
    expect(
      validateManualRFQLineItem(completeItem({ majorCategory: 'All Categories', minorCategory: 'Plumbing' })).minorCategory
    ).toBe(MANUAL.minorNotApplicable);
  });

  it.each([[null], [0], [-5], [Number.NaN]])('rejects a quantity of %p', (quantity) => {
    expect(validateManualRFQLineItem(completeItem({ quantity })).quantity).toBe(
      MANUAL.quantityRequired
    );
  });

  it('treats whitespace as blank', () => {
    const errors = validateManualRFQLineItem(
      completeItem({ itemName: '   ', unit: '  ' })
    );
    expect(errors.itemName).toBeDefined();
    expect(errors.unit).toBeDefined();
  });

  // Vendors quote against the specification, so a row without one cannot be dispatched.
  it('requires a technical specification, not just whitespace', () => {
    expect(validateManualRFQLineItem(completeItem({ technicalSpecs: '' })).technicalSpecs).toBe(MANUAL.specsRequired);
    expect(validateManualRFQLineItem(completeItem({ technicalSpecs: '   ' })).technicalSpecs).toBe(MANUAL.specsRequired);
  });

  it('does not require or reject a per-row target date', () => {
    expect(validateManualRFQLineItem(completeItem({ targetDate: '' }))).toEqual({});
    expect(validateManualRFQLineItem(completeItem({ targetDate: '2020-01-01' }))).toEqual({});
  });

  it('validates isPastDateString edge cases', () => {
    expect(isPastDateString('')).toBe(false);
    expect(isPastDateString(null)).toBe(false);
    expect(isPastDateString(undefined)).toBe(false);
    expect(isPastDateString('   ')).toBe(false);
    expect(isPastDateString('not-a-date')).toBe(false);
    expect(isPastDateString('2020-01-01')).toBe(true);
    expect(isPastDateString('2099-12-31')).toBe(false);
  });
});

describe('validateManualRFQForm', () => {
  it('accepts a complete form', () => {
    expect(validateManualRFQForm(completeForm())).toEqual({
      isValid: true,
      formErrors: {},
      lineItemErrors: {},
    });
  });

  it('rejects a form with a target delivery date in the past', () => {
    const { isValid, formErrors } = validateManualRFQForm(completeForm({ targetDeliveryDate: '2020-01-01' }));
    expect(isValid).toBe(false);
    expect(formErrors.targetDeliveryDate).toBe('Target date cannot be earlier than today.');
  });

  it('requires a title, not just whitespace', () => {
    const { isValid, formErrors } = validateManualRFQForm(completeForm({ title: '   ' }));
    expect(isValid).toBe(false);
    expect(formErrors.title).toBe(MANUAL.titleRequired);
  });

  it('requires a target delivery date', () => {
    const { isValid, formErrors } = validateManualRFQForm(completeForm({ targetDeliveryDate: '' }));
    expect(isValid).toBe(false);
    expect(formErrors.targetDeliveryDate).toBe(MANUAL.targetDateRequired);
  });

  it.each([['ab'], ['x'.repeat(201)]])('rejects a title of length %s', (title) => {
    const { formErrors } = validateManualRFQForm(completeForm({ title }));
    expect(formErrors.title).toContain('between 3 and 200');
  });

  it('rejects titles containing unallowed special characters', () => {
    const invalidTitle = 'jfuehui8744827992008!@@#$*7*(|_+/?*@@@@&^@22(@(876787556';
    const { isValid, formErrors } = validateManualRFQForm(completeForm({ title: invalidTitle }));
    expect(isValid).toBe(false);
    expect(formErrors.title).toBe(MANUAL.titleInvalidCharacters);
  });

  it('accepts titles with allowed procurement punctuation', () => {
    const validTitle = 'Pump (P-101): SS316 & Allied Parts - Phase 2, Lot.3 / Model "A"';
    const { isValid, formErrors } = validateManualRFQForm(completeForm({ title: validTitle }));
    expect(isValid).toBe(true);
    expect(formErrors.title).toBeUndefined();
  });

  it('marks form invalid when apiPincodeError is provided', () => {
    const { isValid, formErrors } = validateManualRFQForm(
      completeForm(),
      'PIN code not found in postal directory. Please enter a valid delivery PIN code.'
    );
    expect(isValid).toBe(false);
    expect(formErrors.deliveryPincode).toBe(
      'PIN code not found in postal directory. Please enter a valid delivery PIN code.'
    );
  });

  it('requires a delivery location', () => {
    const { isValid, formErrors } = validateManualRFQForm(completeForm({ deliveryLocation: '  ' }));
    expect(isValid).toBe(false);
    expect(formErrors.deliveryLocation).toBe(MANUAL.deliveryLocationRequired);
  });

  it.each([['X'], ['y'.repeat(201)]])('rejects a delivery location of %s', (deliveryLocation) => {
    const { formErrors } = validateManualRFQForm(completeForm({ deliveryLocation }));
    expect(formErrors.deliveryLocation).toContain('between 3 and 200');
  });

  // Blank and malformed are reported differently: telling a buyer who typed
  // nothing that the format is wrong sends them hunting for a typo.
  it('distinguishes a blank pincode from a malformed or dummy one', () => {
    expect(validateManualRFQForm(completeForm({ deliveryPincode: '' })).formErrors.deliveryPincode).toBe(
      MANUAL.deliveryPincodeRequired
    );
    expect(validateManualRFQForm(completeForm({ deliveryPincode: '!!' })).formErrors.deliveryPincode).toBe(
      MANUAL.deliveryPincodeInvalid
    );
    expect(validateManualRFQForm(completeForm({ deliveryPincode: '123456' })).formErrors.deliveryPincode).toBe(
      MANUAL.deliveryPincodeDummy
    );
    expect(validateManualRFQForm(completeForm({ deliveryPincode: '111111' })).formErrors.deliveryPincode).toBe(
      MANUAL.deliveryPincodeDummy
    );
  });

  it('accepts an international zipcode', () => {
    expect(validateManualRFQForm(completeForm({ deliveryPincode: 'SW1A 1AA' })).isValid).toBe(true);
  });

  // Optional, unlike the destination: a buyer need not publish a ceiling.
  it('allows an unanswered budget', () => {
    expect(validateManualRFQForm(completeForm({ estimatedBudget: null })).isValid).toBe(true);
  });

  it('allows a zero budget', () => {
    expect(validateManualRFQForm(completeForm({ estimatedBudget: 0 })).isValid).toBe(true);
  });

  it('rejects a negative budget', () => {
    const { formErrors } = validateManualRFQForm(completeForm({ estimatedBudget: -1 }));
    expect(formErrors.estimatedBudget).toBe(MANUAL.budgetNegative);
  });

  it('requires at least one line item', () => {
    const { isValid, formErrors } = validateManualRFQForm(completeForm({ lineItems: [] }));
    expect(isValid).toBe(false);
    expect(formErrors.lineItems).toBe(MANUAL.lineItemsRequired);
  });

  it('tolerates a lineItems value that is not an array', () => {
    const form = completeForm();
    // Simulates malformed restored state rather than a type-safe caller.
    const { isValid } = validateManualRFQForm({
      ...form,
      lineItems: undefined as unknown as ManualRFQLineItem[],
    });
    expect(isValid).toBe(false);
  });

  // Keyed by row id so the wizard can put each message against its own row.
  it('reports line-item errors keyed by row id', () => {
    const bad = completeItem({ id: 'row-bad', unit: '' });
    const good = completeItem({ id: 'row-good' });

    const { isValid, lineItemErrors } = validateManualRFQForm(
      completeForm({ lineItems: [good, bad] })
    );

    expect(isValid).toBe(false);
    expect(Object.keys(lineItemErrors)).toEqual(['row-bad']);
    expect(lineItemErrors['row-bad'].unit).toBe(MANUAL.unitRequired);
  });

  // Reported together so a screenful can be fixed in one pass.
  it('reports header and line-item problems in the same result', () => {
    const { formErrors, lineItemErrors } = validateManualRFQForm(
      completeForm({ deliveryPincode: '', lineItems: [completeItem({ id: 'r1', itemName: '' })] })
    );

    expect(formErrors.deliveryPincode).toBeDefined();
    expect(lineItemErrors.r1.itemName).toBeDefined();
  });
});

describe('toExtractedEntity', () => {
  it('maps a keyed row onto the shared line-item shape', () => {
    const entity = toExtractedEntity(completeItem());

    expect(entity.itemName).toBe('Centrifugal Water Pump');
    expect(entity.quantity).toBe(12);
    expect(entity.unit).toBe('Nos');
    expect(entity.majorCategory).toBe('Engineering Spares - Mechanical');
    expect(entity.minorCategory).toBe('Pumps & Accessories');
    // `category` mirrors the minor category, as extraction produces.
    expect(entity.category).toBe('Pumps & Accessories');
  });

  // Nothing classified this row, so there is no confidence to report. The details
  // screen reads the zero and labels the row manual rather than claiming 0%.
  it('reports no confidence rather than a low one', () => {
    expect(toExtractedEntity(completeItem()).confidence).toBe(MANUAL_ENTRY_CONFIDENCE);
    expect(MANUAL_ENTRY_CONFIDENCE).toBe(0);
  });

  it('trims every text field', () => {
    const entity = toExtractedEntity(completeItem({ itemName: '  Pump  ', unit: ' Nos ' }));
    expect(entity.itemName).toBe('Pump');
    expect(entity.unit).toBe('Nos');
  });

  it('coerces an unanswered quantity to zero', () => {
    expect(toExtractedEntity(completeItem({ quantity: null })).quantity).toBe(0);
  });
});

describe('sourcing mode is chosen by the buyer', () => {
  it('blocks a form with no sourcing mode chosen and names the field', () => {
    const result = validateManualRFQForm(completeForm({ sourcingMode: null }));

    expect(result.isValid).toBe(false);
    expect(result.formErrors.sourcingMode).toBe(UI_STRINGS.manualRfq.sourcingModeRequired);
  });

  it('accepts a form once a mode is chosen', () => {
    const result = validateManualRFQForm(completeForm({ sourcingMode: 'mode_2' }));

    expect(result.formErrors.sourcingMode).toBeUndefined();
  });

  it('refuses to build a dispatch payload without a chosen mode', () => {
    expect(() => toRFQCreatePayload(completeForm({ sourcingMode: null }))).toThrow(
      UI_STRINGS.manualRfq.sourcingModeRequired
    );
  });
});

describe('toRFQCreatePayload', () => {
  it('builds the API body from a complete form', () => {
    const payload = toRFQCreatePayload(completeForm());

    expect(payload.title).toBe('Mechanical Spares Procurement');
    expect(payload.category).toBe('Engineering Spares - Mechanical');
    expect(payload.source).toBe('manual_entry');
    expect(payload.status).toBe(MANUAL.defaultStatus);
    expect(payload.budget).toBe(348000);
    expect(payload.deliveryPincode).toBe('400701');
    expect(payload.extractedEntities).toHaveLength(1);
  });

  // The header fields are not visible in the wizard and go stale when rows change.
  it('takes the RFQ category from the line items, not a stale header', () => {
    const payload = toRFQCreatePayload(
      completeForm({
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: '',
        lineItems: [
          {
            ...createEmptyManualRFQLineItem(),
            itemName: 'pencil',
            technicalSpecs: '40 cm',
            quantity: 20,
            unit: 'Nos',
            majorCategory: 'Others – New Product',
            minorCategory: 'Stationery',
          },
        ],
      })
    );
    expect(payload.category).toBe('Others – New Product');
    expect(payload.majorCategory).toBe('Others – New Product');
    expect(payload.minorCategory).toBe('Stationery');
  });

  it('never pairs the header minor with a major it does not belong to', () => {
    const payload = toRFQCreatePayload(
      completeForm({
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Bearings & Accessories',
        lineItems: [
          { ...completeForm().lineItems[0], majorCategory: 'IT', minorCategory: 'Laptop' },
          { ...completeForm().lineItems[0], id: 'row-2', majorCategory: 'IT', minorCategory: 'Laptop' },
          { ...completeForm().lineItems[0], id: 'row-3', majorCategory: 'Civil Works', minorCategory: 'Plumbing' },
        ],
      })
    );
    expect(payload.majorCategory).toBe('IT');
    expect(payload.minorCategory).toBe('Laptop');
  });

  it('syncHeaderCategory clears a stale header from the rows and is a no-op when in sync', () => {
    const { syncHeaderCategory } = require('@/lib/manualRfqModel');
    const stale = completeForm({
      majorCategory: 'Engineering Spares - Mechanical',
      minorCategory: 'Bearings & Accessories',
      lineItems: [{ ...completeForm().lineItems[0], majorCategory: 'Others – New Product', minorCategory: 'Stationery' }],
    });
    const synced = syncHeaderCategory(stale);
    expect(synced.majorCategory).toBe('Others – New Product');
    expect(synced.minorCategory).toBe('Stationery');
    expect(syncHeaderCategory(synced)).toBe(synced);

    const noRowMajor = completeForm({
      lineItems: [{ ...completeForm().lineItems[0], majorCategory: '', minorCategory: '' }],
    });
    expect(syncHeaderCategory(noRowMajor)).toBe(noRowMajor);
  });

  // The server allocates the number, following the Java scheme. The wizard used to
  // mint one with Math.random(), which could collide.
  it('never sends an RFQ number', () => {
    const payload = toRFQCreatePayload(completeForm());
    expect(payload).not.toHaveProperty('rfqNumber');
    expect(payload).not.toHaveProperty('rfqId');
    expect(payload).not.toHaveProperty('id');
  });

  it('sends the title the buyer entered, trimmed, and never substitutes a line item name', () => {
    const payload = toRFQCreatePayload(completeForm({ title: '  Pump replacement  ' }));
    expect(payload.title).toBe('Pump replacement');
  });

  it('falls back to the leading line item for a blank header category', () => {
    const payload = toRFQCreatePayload(completeForm({ majorCategory: '' }));
    expect(payload.category).toBe('Engineering Spares - Mechanical');
  });

  it('sends the target delivery date the buyer entered', () => {
    const payload = toRFQCreatePayload(completeForm({ targetDeliveryDate: A_FUTURE_DATE }));
    expect(payload.targetDeliveryDate).toBe(A_FUTURE_DATE);
  });

  // The column is NOT NULL, and zero renders as "not set" rather than a real
  // ceiling of nothing.
  it('sends zero for an unanswered budget', () => {
    expect(toRFQCreatePayload(completeForm({ estimatedBudget: null })).budget).toBe(0);
  });

  it('handles empty lineItems safely in toRFQCreatePayload', () => {
    const payload = toRFQCreatePayload(completeForm({ title: '', majorCategory: '', targetDeliveryDate: '', lineItems: [] }));
    expect(payload.title).toBe('');
    expect(payload.category).toBe('');
    expect(payload.targetDeliveryDate).toBe('');
  });

  it('tolerates a form with no line items', () => {
    const payload = toRFQCreatePayload(completeForm({ lineItems: [] }));
    expect(payload.title).toBe('Mechanical Spares Procurement');
    expect(payload.extractedEntities).toEqual([]);
  });

  it('carries attachments through unchanged', () => {
    const attachment = {
      id: 'a1',
      fileName: 'annexure.pdf',
      mimeType: 'application/pdf',
      size: 2048,
      uploadedAt: '2026-09-02T11:07:16.000Z',
    };
    expect(toRFQCreatePayload(completeForm({ attachments: [attachment] })).attachments).toEqual([
      attachment,
    ]);
  });

  it('supports passing custom source such as ai_extraction', () => {
    const payload = toRFQCreatePayload(completeForm(), undefined, 'ai_extraction');
    expect(payload.source).toBe('ai_extraction');
  });
});

describe('line item collection helpers', () => {
  it('appends an empty row without mutating the original form', () => {
    const form = completeForm();
    const next = addManualRFQLineItem(form);

    expect(next.lineItems).toHaveLength(2);
    expect(form.lineItems).toHaveLength(1);
    expect(next.lineItems[1].itemName).toBe('');
  });

  it('removes a row by id', () => {
    const form = completeForm({ lineItems: [completeItem({ id: 'a' }), completeItem({ id: 'b' })] });
    expect(removeManualRFQLineItem(form, 'a').lineItems.map((i) => i.id)).toEqual(['b']);
  });

  it('leaves the form alone when removing an unknown id', () => {
    const form = completeForm();
    expect(removeManualRFQLineItem(form, 'nope').lineItems).toHaveLength(1);
  });

  it('patches only the targeted row', () => {
    const form = completeForm({ lineItems: [completeItem({ id: 'a' }), completeItem({ id: 'b' })] });
    const next = updateManualRFQLineItem(form, 'a', { itemName: 'Gate Valve' });

    expect(next.lineItems[0].itemName).toBe('Gate Valve');
    expect(next.lineItems[1].itemName).toBe('Centrifugal Water Pump');
  });

  // A minor category from the previous major is not valid under the new one, and
  // leaving it would dispatch a mismatched pair to vendors.
  it('clears the minor category when the major changes', () => {
    const form = completeForm({ lineItems: [completeItem({ id: 'a' })] });
    const next = updateManualRFQLineItem(form, 'a', { majorCategory: 'Raw Materials & Metals' });

    expect(next.lineItems[0].majorCategory).toBe('Raw Materials & Metals');
    expect(next.lineItems[0].minorCategory).toBe('');
  });

  it('keeps the minor category when the major is re-set to the same value', () => {
    const form = completeForm({ lineItems: [completeItem({ id: 'a' })] });
    const next = updateManualRFQLineItem(form, 'a', {
      majorCategory: 'Engineering Spares - Mechanical',
    });
    expect(next.lineItems[0].minorCategory).toBe('Pumps & Accessories');
  });

  it('keeps the minor category when only another field changes', () => {
    const form = completeForm({ lineItems: [completeItem({ id: 'a' })] });
    const next = updateManualRFQLineItem(form, 'a', { quantity: 4 });
    expect(next.lineItems[0].minorCategory).toBe('Pumps & Accessories');
  });
});

// ==============================================================================
// fromExtractedEntity
// ==============================================================================
// The inverse of toExtractedEntity, used when the buyer presses Extract on the
// manual path. The row's two category dropdowns are built from the shared
// taxonomy, so a value that is not in it has no matching option: the select shows
// nothing while still holding a value validation would accept. Those values are
// dropped here so the field is genuinely empty and the required-field rules ask
// the buyer for it.

describe('fromExtractedEntity', () => {
  const MAJOR = categoriesData[0].majorCategory;
  const MINOR = categoriesData[0].minorCategories[0];

  function extracted(overrides: Partial<ExtractedEntity> = {}): ExtractedEntity {
    return {
      id: 'ent-1',
      itemName: 'Industrial Electric Motor, 15 HP',
      quantity: 5,
      unit: 'Nos',
      targetDate: A_FUTURE_DATE,
      technicalSpecs: '3-Phase, 415V, IE3 efficiency',
      confidence: 90,
      category: MINOR,
      majorCategory: MAJOR,
      minorCategory: MINOR,
      ...overrides,
    };
  }

  it('carries every extracted field onto an editable row', () => {
    const row = fromExtractedEntity(extracted());

    expect(row).toMatchObject({
      id: 'ent-1',
      itemName: 'Industrial Electric Motor, 15 HP',
      technicalSpecs: '3-Phase, 415V, IE3 efficiency',
      quantity: 5,
      unit: 'Nos',
      targetDate: A_FUTURE_DATE,
      majorCategory: MAJOR,
      minorCategory: MINOR,
    });
  });

  it('mints an id when the extraction supplied none', () => {
    expect(fromExtractedEntity(extracted({ id: '' })).id).toMatch(/^manual-item-/);
  });

  // Zero from an extraction means "could not read one", not "none wanted".
  it('reports an unreadable quantity as unanswered rather than zero', () => {
    expect(fromExtractedEntity(extracted({ quantity: 0 })).quantity).toBeNull();
  });

  it('keeps a fractional quantity', () => {
    expect(fromExtractedEntity(extracted({ quantity: 2.5 })).quantity).toBe(2.5);
  });

  // The document's own category is KEPT even when it is not in the master, so
  // the buyer sees what the document stated instead of two blank dropdowns. The
  // selects prepend such a value as a selectable option (withStoredValue).
  it('keeps a major category the taxonomy does not contain', () => {
    const row = fromExtractedEntity(
      extracted({ majorCategory: 'Medical Equipment', minorCategory: 'Patient Monitors' })
    );

    expect(row.majorCategory).toBe('Medical Equipment');
    expect(row.minorCategory).toBe('Patient Monitors');
  });

  it('clears an invalid minor when it does not belong to a master major', () => {
    const row = fromExtractedEntity(
      extracted({ majorCategory: MAJOR, minorCategory: 'Not A Real Minor' })
    );

    expect(row.majorCategory).toBe(MAJOR);
    expect(row.minorCategory).toBe('');
  });

  it('rejects an invalid minor category for a given major during line item validation', () => {
    const errors = validateManualRFQLineItem(
      completeItem({ majorCategory: 'Civil Works', minorCategory: 'Food & Beverages' })
    );
    expect(errors.minorCategory).toBeDefined();
  });

  it('rejects an unknown header major category during form validation', () => {
    const res = validateManualRFQForm(
      completeForm({ majorCategory: 'Completely Unknown Major' })
    );
    expect(res.formErrors.majorCategory).toBeDefined();
  });

  it('clears minor category when changing major category to one that does not own it', () => {
    const form = completeForm();
    const itemId = form.lineItems[0].id;
    const updated = updateManualRFQLineItem(form, itemId, { majorCategory: 'Civil Works' });
    expect(updated.lineItems[0].majorCategory).toBe('Civil Works');
    expect(updated.lineItems[0].minorCategory).toBe('');
  });

  it('keeps a known taxonomy category pair as stated', () => {
    const knownMinor = categoriesData[0].minorCategories[0];
    const row = fromExtractedEntity(
      extracted({ majorCategory: MAJOR, minorCategory: knownMinor })
    );

    expect(row.majorCategory).toBe(MAJOR);
    expect(row.minorCategory).toBe(knownMinor);
  });

  it('leaves both categories empty when the extraction named neither', () => {
    const row = fromExtractedEntity(
      extracted({ majorCategory: undefined, minorCategory: undefined, category: undefined })
    );

    expect(row.majorCategory).toBe('');
    expect(row.minorCategory).toBe('');
  });

  it('keeps a stated payload-level category as the minor when no major was given', () => {
    const row = fromExtractedEntity(
      extracted({ majorCategory: undefined, minorCategory: undefined, category: 'Medical Supplies' })
    );

    // The document's category is kept so the row is not left blank; the select
    // prepends it as a selectable option.
    expect(row.minorCategory).toBe('Medical Supplies');
  });

  // A round trip through the payload shape must not lose the pair.
  it('survives a round trip through toExtractedEntity', () => {
    const row = fromExtractedEntity(toExtractedEntity(completeItem()));

    expect(row.majorCategory).toBe(completeItem().majorCategory);
    expect(row.minorCategory).toBe(completeItem().minorCategory);
  });

  it('validates non-existent major and minor without major on line items', () => {
    const errFakeMajor = validateManualRFQLineItem(
      completeItem({ majorCategory: 'FakeNonExistentMajor', minorCategory: '' })
    );
    expect(errFakeMajor.majorCategory).toBe(MANUAL.majorCategoryUnknown);

    const errNoMajorWithMinor = validateManualRFQLineItem(
      completeItem({ majorCategory: '', minorCategory: 'Plumbing' })
    );
    expect(errNoMajorWithMinor.minorCategory).toBe(MANUAL.minorWithoutMajor);
  });

  it('infers major category from known minor category during fromExtractedEntity', () => {
    const row = fromExtractedEntity(
      extracted({ majorCategory: '', minorCategory: 'Plumbing' })
    );
    expect(row.majorCategory).toBe('Civil Works');
    expect(row.minorCategory).toBe('Plumbing');
  });

  it('updates manual RFQ line item with explicit minor category in patch', () => {
    const form = completeForm();
    const itemId = form.lineItems[0].id;
    // Valid minor under new major
    const updatedValid = updateManualRFQLineItem(form, itemId, {
      majorCategory: 'Civil Works',
      minorCategory: 'Plumbing',
    });
    expect(updatedValid.lineItems[0].majorCategory).toBe('Civil Works');
    expect(updatedValid.lineItems[0].minorCategory).toBe('Plumbing');

    // Invalid minor under new major
    const updatedInvalid = updateManualRFQLineItem(form, itemId, {
      majorCategory: 'Civil Works',
      minorCategory: 'Food & Beverages',
    });
    expect(updatedInvalid.lineItems[0].majorCategory).toBe('Civil Works');
    expect(updatedInvalid.lineItems[0].minorCategory).toBe('');
  });

  describe('unit and quantity extraction in fromExtractedEntity', () => {
    it('extracts unit and numeric quantity when combined in quantity string', () => {
      const row = fromExtractedEntity(
        extracted({ quantity: '10 Nos' as any, unit: '' })
      );
      expect(row.quantity).toBe(10);
      expect(row.unit).toBe('Nos');
    });

    it('extracts quantity and unit from alternate property names (qty / uom)', () => {
      const row = fromExtractedEntity({
        ...extracted(),
        qty: 25,
        uom: 'Mtr',
        quantity: undefined as any,
        unit: '',
      } as any);
      expect(row.quantity).toBe(25);
      expect(row.unit).toBe('Mtr');
    });

    it('extracts unit from itemName when unit is omitted', () => {
      const row = fromExtractedEntity(
        extracted({ itemName: 'Centrifugal Pump (5 Sets)', quantity: 5, unit: '' })
      );
      expect(row.quantity).toBe(5);
      expect(row.unit).toBe('Sets');
    });

    it('defaults unit to Nos when omitted from entity without explicit unit', () => {
      const row = fromExtractedEntity(
        extracted({ itemName: 'Business Laptops', quantity: 20, unit: '' })
      );
      expect(row.quantity).toBe(20);
      expect(row.unit).toBe('Nos');
    });
  });

  describe('pincode-location consistency & category-UOM validation', () => {
    const {
      validateManualRFQForm: validateForm,
      validateManualRFQLineItem: validateItem,
      getAllowedUnitsForCategory,
      isUnitAllowedForCategory,
      createEmptyManualRFQForm,
      createEmptyManualRFQLineItem,
    } = require('@/lib/manualRfqModel');
    const { doesLocationMatchPostOffices } = require('@/lib/validationSchemas');

    it('rejects a manually changed delivery location that does not match the validated pincode', () => {
      const form = {
        ...createEmptyManualRFQForm(),
        title: 'CCTV Camera Supply',
        deliveryPincode: '560001',
        deliveryLocation: 'Mumbai, Maharashtra',
        targetDeliveryDate: '2099-12-31',
        sourcingMode: 'mode_2' as const,
        lineItems: [
          {
            ...createEmptyManualRFQLineItem(),
            itemName: 'Dome CCTV Camera',
            technicalSpecs: '4MP IP67',
            quantity: 4,
            unit: 'Nos',
            majorCategory: 'All Categories',
            minorCategory: '',
          },
        ],
      };
      const offices = [
        { Name: 'Bengaluru GPO', District: 'Bengaluru', State: 'Karnataka', Division: 'Bengaluru East' },
      ];

      const res = validateForm(form, null, offices);
      expect(res.isValid).toBe(false);
      expect(res.formErrors.deliveryLocation).toContain('does not match pincode 560001');

      // Matching city/plant address within Bengaluru passes
      const okRes = validateForm(
        { ...form, deliveryLocation: 'Plot 42, Peenya Industrial Area, Bengaluru, Karnataka' },
        null,
        offices
      );
      expect(okRes.formErrors.deliveryLocation).toBeUndefined();

      // Empty offices or state-only fallback coverage
      expect(doesLocationMatchPostOffices('Anywhere', [])).toEqual({ matches: true });
      expect(doesLocationMatchPostOffices('', offices)).toEqual({ matches: true });
      expect(
        doesLocationMatchPostOffices('Karnataka', [{ Name: '', District: '', State: 'Karnataka' }])
      ).toEqual({ matches: true });
      expect(
        doesLocationMatchPostOffices('Delhi', [{ Name: '', District: '', State: 'Karnataka' }])
      ).toEqual({ matches: false, expectedLocation: 'Karnataka' });
    });

    it('accepts Reams for copier paper under Others – New Product / Stationery', () => {
      expect(isUnitAllowedForCategory('Reams', 'Others – New Product', 'Stationery')).toBe(true);
      expect(isUnitAllowedForCategory('Ream', 'Others – New Product', 'Stationery')).toBe(true);
      expect(isUnitAllowedForCategory('reams', 'Packing Material', 'Paper Printing')).toBe(true);
      const paper = validateItem({
        ...createEmptyManualRFQLineItem(),
        itemName: 'A4 Copier Paper',
        technicalSpecs: '75 GSM, 500 sheets per ream',
        quantity: 200,
        unit: 'Reams',
        majorCategory: 'Others – New Product',
        minorCategory: 'Stationery',
      });
      expect(paper.unit).toBeUndefined();
    });

    it('rejects incompatible UOM for category (e.g. 4 mtr of CCTV) and accepts valid category UOMs', () => {
      const { setCategoryTaxonomy } = require('@/lib/categoryTaxonomy');
      setCategoryTaxonomy([
        { majorCategory: 'IT', minorCategories: ['CCTV', 'Software', 'Networking Equipment'] },
        { majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Cables & Wires'] },
      ]);

      expect(getAllowedUnitsForCategory('IT', 'CCTV')).not.toContain('Mtr');
      expect(getAllowedUnitsForCategory('IT', 'Software')).toContain('License');
      expect(getAllowedUnitsForCategory('IT', 'Networking Equipment')).toContain('Mtr');
      expect(getAllowedUnitsForCategory('Unknown Category')).toContain('Nos');
      expect(isUnitAllowedForCategory('', 'IT', 'CCTV')).toBe(true);
      expect(isUnitAllowedForCategory('Mtr', 'All Categories')).toBe(true);

      const badCctv = validateItem({
        ...createEmptyManualRFQLineItem(),
        itemName: 'CCTV Camera',
        technicalSpecs: '4MP Dome',
        quantity: 4,
        unit: 'Mtr',
        majorCategory: 'IT',
        minorCategory: 'CCTV',
      });
      expect(badCctv.unit).toContain('not valid for CCTV');

      const goodCctv = validateItem({
        ...createEmptyManualRFQLineItem(),
        itemName: 'CCTV Camera',
        technicalSpecs: '4MP Dome',
        quantity: 4,
        unit: 'Nos',
        majorCategory: 'IT',
        minorCategory: 'CCTV',
      });
      expect(goodCctv.unit).toBeUndefined();
    });
  });

  describe('Others custom currency validation & payload', () => {
    it('requires currencyName and valid currency code when Others is selected', () => {
      const invalidOthers = validateManualRFQForm(completeForm({ currency: 'OTHERS', currencyName: '' }));
      expect(invalidOthers.isValid).toBe(false);
      expect(invalidOthers.formErrors.currencyName).toBe(UI_STRINGS.manualRfqModal.currencyNameRequired);
      expect(invalidOthers.formErrors.currency).toBe(UI_STRINGS.manualRfqModal.currencyCodeRequired);

      const validOthers = validateManualRFQForm(
        completeForm({ currency: 'JPY', currencyName: 'Japanese Yen' })
      );
      expect(validOthers.isValid).toBe(true);
      const customPayload = toRFQCreatePayload(
        completeForm({ currency: 'JPY', currencyName: 'Japanese Yen' })
      );
      expect(customPayload.currency).toBe('JPY');
      expect(customPayload.currencyName).toBe('Japanese Yen');

      const presetPayload = toRFQCreatePayload(
        completeForm({ currency: 'USD', currencyName: 'Should Be Ignored' })
      );
      expect(presetPayload.currency).toBe('USD');
      expect(presetPayload.currencyName).toBeUndefined();
    });
  });

  describe('Mode 3 Procucev Network dispatch/evaluation policy payload', () => {
    it('defaults mode3ProcucevDispatchPolicy to direct_send_and_evaluate on mode_3 and omits it on modes 0/1/2', () => {
      const m3Default = toRFQCreatePayload(completeForm({ sourcingMode: 'mode_3' }));
      expect(m3Default.mode3ProcucevDispatchPolicy).toBe('direct_send_and_evaluate');

      const m3EvalFirst = toRFQCreatePayload(
        completeForm({ sourcingMode: 'mode_3', mode3ProcucevDispatchPolicy: 'evaluate_and_send' })
      );
      expect(m3EvalFirst.mode3ProcucevDispatchPolicy).toBe('evaluate_and_send');

      for (const mode of ['mode_0', 'mode_1', 'mode_2'] as const) {
        const other = toRFQCreatePayload(
          completeForm({ sourcingMode: mode, mode3ProcucevDispatchPolicy: 'evaluate_and_send' })
        );
        expect(other.mode3ProcucevDispatchPolicy).toBeUndefined();
      }
    });
  });
});
