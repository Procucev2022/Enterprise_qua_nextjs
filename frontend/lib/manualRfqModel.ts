// ==============================================================================
// MANUAL RFQ ENTRY MODEL
// ==============================================================================
// Construction, validation and submission of the manual RFQ form. The wizard
// drives this rather than holding a dozen loose useState values, so the rules
// about when an RFQ may be dispatched live in one place and are testable without
// rendering a screen.
//
// Two decisions worth stating:
//
//   A blank row is blank. Defaults used to be pre-filled — quantity 1, unit Nos,
//   today's date and the first taxonomy pair — which read as answers the buyer had
//   given. A quantity of 1 and a category of "Civil Works" are exactly the values
//   that get dispatched to vendors unnoticed, so every field starts empty and
//   `quantity` starts null.
//
//   Every field is mandatory except the budget. A document can price nothing, and
//   requiring a figure only made buyers invent a ceiling that vendors then quoted
//   against. Each other field is something a vendor quotes against or routes on, so
//   a quote raised without one cannot be compared against a complete one.
// ==============================================================================

import {
  hasMajorCategory,
  hasMinorCategory,
  autoCategorizeItem,
  findMajorForMinor,
  dominantMajorCategory,
} from './categoryTaxonomy';
import {
  PINCODE_PATTERN,
  isDummyPincode,
  doesLocationMatchPostOffices,
  type PostOfficeDetail,
} from './validationSchemas';
import { UI_STRINGS, formatString } from './uiStrings';
import {
  DEFAULT_CURRENCY,
  MODE3_DISPATCH_POLICY,
  isPresetCurrencyCode,
  isValidCustomCurrencyCode,
  normalizeCurrencyCode,
  normalizeCurrencyName,
} from './constants';
import type {
  ExtractedEntity,
  ManualRFQForm,
  ManualRFQLineItem,
  ManualRFQLineItemErrors,
  ManualRFQValidation,
  RFQCreatePayload,
  RFQSource,
  SourcingMode,
} from './types';

const MANUAL = UI_STRINGS.manualRfq;

/** Confidence reported for a hand-keyed row. Zero means "no AI involved", not "AI was unsure". */
export const MANUAL_ENTRY_CONFIDENCE = 0;

// The row's two category selects are built from the shared taxonomy: the major
// select lists the majors, and the minor select lists only the minors under the
// chosen major. A category the document stated that is NOT in the master is kept
// anyway (see fromExtractedEntity) and the selects prepend it as a selectable
// option (withStoredValue / withStoredCategory), so the document's exact category
// is shown and the buyer can keep it or swap it for a taxonomy value — instead of
// being silently dropped to blank. A value the master DOES contain is normalised
// to the master's own spelling.
//
// Read from the taxonomy registry at call time rather than captured into module
// constants at import time: the master is fetched from the database now, so it is
// not available when this module is first evaluated.

/**
 * The major category a buyer picks when no single category applies. It satisfies the
 * major requirement, and its minor category is not applicable, so none is required.
 */
const ALL_CATEGORIES = 'All Categories';

const TITLE_MIN_LENGTH = 3;
const TITLE_MAX_LENGTH = 200;
const LOCATION_MIN_LENGTH = 3;
const LOCATION_MAX_LENGTH = 200;

/** Allowed characters in RFQ title: letters, numbers, spaces, and safe procurement punctuation. */
export const RFQ_TITLE_PATTERN = /^[A-Za-z0-9\s\-–—_.,/&'"+():]+$/;

const DEFAULT_ALLOWED_UOMS = [
  'Nos', 'Pcs', 'Set', 'Unit', 'Kg', 'Gm', 'MT', 'Ltr', 'Ml', 'Mtr', 'Ft', 'Sqft', 'Sqm',
  'Cum', 'Cft', 'Roll', 'Box', 'Bag', 'Pack', 'Pair', 'Kit', 'Lot', 'Drum', 'LS',
  // Paper (copier paper, stationery) is bought by the ream of 500 sheets.
  'Ream',
];

const DISCRETE_HARDWARE_UOMS = ['Nos', 'Pcs', 'Set', 'Unit', 'Box', 'Kit', 'Pair', 'Pack', 'Lot'];
const SOFTWARE_UOMS = ['License', 'User', 'Seat', 'Nos', 'Set', 'Unit', 'Month', 'Year', 'Lot'];
const NETWORKING_UOMS = ['Nos', 'Pcs', 'Set', 'Unit', 'Mtr', 'Ft', 'Roll', 'Box', 'Kit', 'Lot'];

const MAJOR_CATEGORY_UOMS: Record<string, string[]> = {
  it: DISCRETE_HARDWARE_UOMS,
  'capex - equipment & machinery': ['Nos', 'Set', 'Unit', 'Pcs', 'Kit', 'System', 'Lot'],
  'civil works': ['Sqft', 'Sqm', 'Cft', 'Cum', 'Rmt', 'Mtr', 'Ft', 'Kg', 'MT', 'Bag', 'Roll', 'Nos', 'Pcs', 'Unit', 'Ltr', 'Lot', 'LS'],
  'engineering spares - electrical': ['Nos', 'Pcs', 'Set', 'Unit', 'Mtr', 'Ft', 'Km', 'Roll', 'Coil', 'Box', 'Pair', 'Kit', 'Lot'],
  'engineering spares - mechanical': ['Nos', 'Pcs', 'Set', 'Unit', 'Mtr', 'Ft', 'Kg', 'MT', 'Ltr', 'Roll', 'Pair', 'Kit', 'Box', 'Lot'],
  'occuptional health and safety': ['Nos', 'Pcs', 'Pair', 'Set', 'Kit', 'Box', 'Pack', 'Roll', 'Unit', 'Ltr', 'Kg', 'Lot'],
  'occupational health and safety': ['Nos', 'Pcs', 'Pair', 'Set', 'Kit', 'Box', 'Pack', 'Roll', 'Unit', 'Ltr', 'Kg', 'Lot'],
  'packing material': ['Nos', 'Pcs', 'Roll', 'Box', 'Bag', 'Kg', 'MT', 'Mtr', 'Pack', 'Bundle', 'Sheet', 'Ream', 'Carton', 'Set', 'Lot'],
  'raw material': ['Kg', 'Gm', 'MT', 'Ton', 'Ltr', 'Ml', 'Kl', 'Mtr', 'Sqm', 'Sqft', 'Cum', 'Bag', 'Drum', 'Barrel', 'Sheet', 'Roll', 'Nos', 'Pcs', 'Lot'],
  logistics: ['Trip', 'MT', 'Ton', 'Kg', 'Km', 'Cbm', 'Cft', 'Container', 'Pallet', 'Box', 'Lot', 'Nos', 'Day', 'Month', 'Hrs', 'LS'],
  'professional services': ['LS', 'Lot', 'Hrs', 'Day', 'Week', 'Month', 'Year', 'Manday', 'Visit', 'Project', 'Nos', 'Set', 'Unit', 'License', 'User', 'Sqft', 'Sqm'],
  'others – new service': ['LS', 'Lot', 'Hrs', 'Day', 'Week', 'Month', 'Year', 'Manday', 'Visit', 'Project', 'Nos', 'Set', 'Unit', 'License', 'User', 'Sqft', 'Sqm'],
  'others - new service': ['LS', 'Lot', 'Hrs', 'Day', 'Week', 'Month', 'Year', 'Manday', 'Visit', 'Project', 'Nos', 'Set', 'Unit', 'License', 'User', 'Sqft', 'Sqm'],
};

const UOM_ALIASES: Record<string, string> = {
  no: 'nos', nos: 'nos', number: 'nos', numbers: 'nos', ea: 'nos', each: 'nos',
  pc: 'pcs', pcs: 'pcs', piece: 'pcs', pieces: 'pcs',
  unit: 'unit', units: 'unit',
  set: 'set', sets: 'set',
  box: 'box', boxes: 'box',
  kit: 'kit', kits: 'kit',
  pair: 'pair', pairs: 'pair',
  pack: 'pack', packs: 'pack', pkt: 'pack',
  lot: 'lot', lots: 'lot',
  system: 'system', systems: 'system',
  license: 'license', licenses: 'license', licence: 'license', licences: 'license',
  user: 'user', users: 'user',
  seat: 'seat', seats: 'seat',
  mtr: 'mtr', mtrs: 'mtr', m: 'mtr', meter: 'mtr', meters: 'mtr', metre: 'mtr', metres: 'mtr',
  ft: 'ft', feet: 'ft', foot: 'ft',
  km: 'km', kms: 'km',
  rmt: 'rmt',
  sqft: 'sqft', 'sq.ft': 'sqft',
  sqm: 'sqm', 'sq.m': 'sqm',
  cft: 'cft',
  cum: 'cum', cbm: 'cbm',
  kg: 'kg', kgs: 'kg', kilogram: 'kg', kilograms: 'kg',
  gm: 'gm', gms: 'gm', g: 'gm', gram: 'gm', grams: 'gm',
  mt: 'mt', ton: 'ton', tons: 'ton', tonne: 'ton', tonnes: 'ton',
  ltr: 'ltr', ltrs: 'ltr', l: 'ltr', liter: 'ltr', liters: 'ltr', litre: 'ltr', litres: 'ltr',
  ml: 'ml', kl: 'kl',
  roll: 'roll', rolls: 'roll',
  coil: 'coil', coils: 'coil',
  bag: 'bag', bags: 'bag',
  bundle: 'bundle', bundles: 'bundle',
  sheet: 'sheet', sheets: 'sheet',
  ream: 'ream', reams: 'ream',
  carton: 'carton', cartons: 'carton',
  drum: 'drum', drums: 'drum',
  barrel: 'barrel', barrels: 'barrel',
  trip: 'trip', trips: 'trip',
  container: 'container', containers: 'container',
  pallet: 'pallet', pallets: 'pallet',
  hr: 'hrs', hrs: 'hrs', hour: 'hrs', hours: 'hrs',
  day: 'day', days: 'day',
  week: 'week', weeks: 'week',
  month: 'month', months: 'month',
  year: 'year', years: 'year',
  manday: 'manday', mandays: 'manday',
  visit: 'visit', visits: 'visit',
  project: 'project', projects: 'project',
  ls: 'ls', lumpsum: 'ls',
};

function normalizeUomToken(raw: string): string {
  const cleaned = clean(raw).toLowerCase();
  return UOM_ALIASES[cleaned] || cleaned;
}

/** Returns the valid Units of Measure (UOM) for a given major/minor procurement category. */
export function getAllowedUnitsForCategory(majorCategory?: string, minorCategory?: string): string[] {
  const majorKey = clean(majorCategory).toLowerCase();
  const minorKey = clean(minorCategory).toLowerCase();

  if (!majorKey || majorKey === ALL_CATEGORIES.toLowerCase()) {
    return DEFAULT_ALLOWED_UOMS;
  }

  if (majorKey === 'it') {
    if (minorKey === 'software') return SOFTWARE_UOMS;
    if (minorKey === 'networking equipment') return NETWORKING_UOMS;
    return DISCRETE_HARDWARE_UOMS;
  }

  return MAJOR_CATEGORY_UOMS[majorKey] || DEFAULT_ALLOWED_UOMS;
}

/** True when the supplied UOM is valid for the item's category. */
export function isUnitAllowedForCategory(unit: string, majorCategory?: string, minorCategory?: string): boolean {
  const cleanedUnit = clean(unit);
  if (!cleanedUnit) return true;
  const majorKey = clean(majorCategory).toLowerCase();
  if (!majorKey || majorKey === ALL_CATEGORIES.toLowerCase()) return true;

  const allowed = getAllowedUnitsForCategory(majorCategory, minorCategory);
  const normalizedInput = normalizeUomToken(cleanedUnit);
  return allowed.some((candidate) => normalizeUomToken(candidate) === normalizedInput);
}

/** Monotonic row ids without colliding when two rows are added in the same millisecond. */
let rowCounter = 0;

/** A genuinely empty line item. Every field is unanswered. */
export function createEmptyManualRFQLineItem(): ManualRFQLineItem {
  rowCounter += 1;
  return {
    id: `manual-item-${Date.now()}-${rowCounter}`,
    itemName: '',
    technicalSpecs: '',
    quantity: null,
    unit: '',
    targetDate: '',
    majorCategory: '',
    minorCategory: '',
  };
}

/** A fresh manual RFQ form carrying exactly one empty row to key into. */
export function createEmptyManualRFQForm(): ManualRFQForm {
  return {
    title: '',
    majorCategory: '',
    minorCategory: '',
    currency: DEFAULT_CURRENCY,
    currencyName: '',
    estimatedBudget: null,
    targetDeliveryDate: '',
    deliveryLocation: '',
    deliveryPincode: '',
    lineItems: [createEmptyManualRFQLineItem()],
    attachments: [],
    sourcingMode: null,
    notificationMode: 'normal',
  };
}

/** Trimmed string, tolerating a value that is not a string at all. */
function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Checks whether an ISO date string (YYYY-MM-DD...) represents a calendar date in the past.
 */
export function isPastDateString(dateStr?: string | null): boolean {
  if (!dateStr || typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  if (!trimmed) return false;
  const dateOnly = trimmed.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) return false;
  const today = new Date().toISOString().slice(0, 10);
  return dateOnly < today;
}

/**
 * Validate one line item.
 *
 * Every field checked here is something a vendor quotes against, which is why a
 * blank one blocks dispatch rather than being silently defaulted.
 */
export function validateManualRFQLineItem(item: ManualRFQLineItem): ManualRFQLineItemErrors {
  const errors: ManualRFQLineItemErrors = {};

  if (clean(item.itemName) === '') {
    errors.itemName = MANUAL.itemNameRequired;
  }
  if (clean(item.technicalSpecs) === '') {
    errors.technicalSpecs = MANUAL.specsRequired;
  }
  // null and 0 are both rejected, but only null means "unanswered".
  if (item.quantity === null || Number.isNaN(item.quantity) || Number(item.quantity) <= 0) {
    errors.quantity = MANUAL.quantityRequired;
  }
  if (clean(item.unit) === '') {
    errors.unit = MANUAL.unitRequired;
  } else if (
    clean(item.majorCategory) !== '' &&
    clean(item.majorCategory) !== ALL_CATEGORIES &&
    !isUnitAllowedForCategory(item.unit, item.majorCategory, item.minorCategory)
  ) {
    const allowed = getAllowedUnitsForCategory(item.majorCategory, item.minorCategory);
    errors.unit = `Unit "${clean(item.unit)}" is not valid for ${clean(item.minorCategory) || clean(item.majorCategory)}. Use: ${allowed.slice(0, 5).join(', ')}.`;
  }

  // A row routes to vendors by its major category, and its minor category narrows that
  // route. All Categories means no narrowing, so it needs no minor category.
  const major = clean(item.majorCategory);
  const minor = clean(item.minorCategory);
  if (major === '') {
    errors.majorCategory = MANUAL.majorCategoryRequired;
    if (minor !== '') {
      errors.minorCategory = MANUAL.minorWithoutMajor;
    }
  } else if (major === ALL_CATEGORIES) {
    if (minor !== '') {
      errors.minorCategory = MANUAL.minorNotApplicable;
    }
  } else {
    if (!hasMajorCategory(item.majorCategory)) {
      errors.majorCategory = MANUAL.majorCategoryUnknown;
    }
    if (minor === '') {
      errors.minorCategory = MANUAL.minorCategoryRequired;
    } else if (!hasMinorCategory(item.majorCategory, item.minorCategory)) {
      errors.minorCategory = MANUAL.minorCategoryNotUnderMajor;
    }
  }

  return errors;
}

/** Is this row complete enough to dispatch? */
export function isManualRFQLineItemComplete(item: ManualRFQLineItem): boolean {
  return Object.keys(validateManualRFQLineItem(item)).length === 0;
}

/**
 * Validates Currency Name & Currency Code when a non-preset ("Others") currency is selected.
 */
export function validateCustomCurrencyFields(
  currency?: unknown,
  currencyName?: unknown
): { currency?: string; currencyName?: string } {
  if (isPresetCurrencyCode(currency)) return {};
  const errors: { currency?: string; currencyName?: string } = {};
  if (normalizeCurrencyName(currencyName).length < 2) {
    errors.currencyName = UI_STRINGS.manualRfqModal.currencyNameRequired;
  }
  if (!isValidCustomCurrencyCode(currency)) {
    errors.currency = UI_STRINGS.manualRfqModal.currencyCodeRequired;
  }
  return errors;
}

/**
 * Validate the whole form.
 *
 * Reports every problem at once rather than the first one, so the buyer can fix a
 * screenful in one pass instead of rediscovering the next error on each attempt.
 */
export function validateManualRFQForm(
  form: ManualRFQForm,
  apiPincodeError?: string | null,
  expectedPostOffices?: PostOfficeDetail[]
): ManualRFQValidation {
  const formErrors: ManualRFQValidation['formErrors'] = {};
  const lineItemErrors: Record<string, ManualRFQLineItemErrors> = {};

  const items = Array.isArray(form.lineItems) ? form.lineItems : [];

  // Validate header category if provided
  if (form.majorCategory && form.majorCategory !== ALL_CATEGORIES && !hasMajorCategory(form.majorCategory)) {
    formErrors.majorCategory = MANUAL.majorCategoryUnknown;
  }

  // The title is required. The server rejects an RFQ without one, so the form says so before submitting.
  const title = clean(form.title);
  if (title === '') {
    formErrors.title = MANUAL.titleRequired;
  } else if (title.length < TITLE_MIN_LENGTH || title.length > TITLE_MAX_LENGTH) {
    formErrors.title = formatString(MANUAL.titleLength, {
      min: TITLE_MIN_LENGTH,
      max: TITLE_MAX_LENGTH,
    });
  } else if (!RFQ_TITLE_PATTERN.test(title) || !/[A-Za-z0-9]/.test(title)) {
    formErrors.title = MANUAL.titleInvalidCharacters;
  }

  const location = clean(form.deliveryLocation);
  if (location === '') {
    formErrors.deliveryLocation = MANUAL.deliveryLocationRequired;
  } else if (location.length < LOCATION_MIN_LENGTH || location.length > LOCATION_MAX_LENGTH) {
    formErrors.deliveryLocation = formatString(MANUAL.deliveryLocationLength, {
      min: LOCATION_MIN_LENGTH,
      max: LOCATION_MAX_LENGTH,
    });
  }

  const pincode = clean(form.deliveryPincode);
  if (pincode === '') {
    formErrors.deliveryPincode = MANUAL.deliveryPincodeRequired;
  } else if (!PINCODE_PATTERN.test(pincode)) {
    formErrors.deliveryPincode = MANUAL.deliveryPincodeInvalid;
  } else if (isDummyPincode(pincode)) {
    formErrors.deliveryPincode = MANUAL.deliveryPincodeDummy;
  } else if (apiPincodeError) {
    formErrors.deliveryPincode = apiPincodeError;
  }

  if (!formErrors.deliveryLocation && !formErrors.deliveryPincode && expectedPostOffices && expectedPostOffices.length > 0) {
    const locMatch = doesLocationMatchPostOffices(location, expectedPostOffices);
    if (!locMatch.matches) {
      formErrors.deliveryLocation = locMatch.expectedLocation
        ? `Delivery location does not match pincode ${pincode} (expected ${locMatch.expectedLocation}).`
        : `Delivery location does not match pincode ${pincode}.`;
    }
  }

  // The buyer chooses the sourcing mode. Nothing is preselected for them, so an unchosen mode blocks dispatch.
  if (form.sourcingMode === null) {
    formErrors.sourcingMode = MANUAL.sourcingModeRequired;
  }

  // Optional, but a negative ceiling is meaningless rather than merely absent.
  if (form.estimatedBudget !== null && Number(form.estimatedBudget) < 0) {
    formErrors.estimatedBudget = MANUAL.budgetNegative;
  }
  const currencyErrors = validateCustomCurrencyFields(form.currency, form.currencyName);
  if (currencyErrors.currencyName) formErrors.currencyName = currencyErrors.currencyName;
  if (currencyErrors.currency) formErrors.currency = currencyErrors.currency;

  // Mandatory, and a date that has already passed cannot be the delivery target.
  if (clean(form.targetDeliveryDate) === '') {
    formErrors.targetDeliveryDate = MANUAL.targetDateRequired;
  } else if (isPastDateString(form.targetDeliveryDate)) {
    formErrors.targetDeliveryDate = MANUAL.targetDateCannotBePast;
  }

  if (items.length === 0) {
    formErrors.lineItems = MANUAL.lineItemsRequired;
  }

  items.forEach((item) => {
    const errors = validateManualRFQLineItem(item);
    if (Object.keys(errors).length > 0) {
      lineItemErrors[item.id] = errors;
    }
  });

  return {
    isValid: Object.keys(formErrors).length === 0 && Object.keys(lineItemErrors).length === 0,
    formErrors,
    lineItemErrors,
  };
}

/**
 * Convert one manual row into the line-item shape the API and the rest of the app
 * already use.
 *
 * `confidence: 0` is honest rather than pessimistic: nothing classified this row,
 * so there is no confidence to report. The details screen reads the zero and
 * labels the row as manually keyed instead of claiming the AI was 0% sure.
 */
export function toExtractedEntity(item: ManualRFQLineItem): ExtractedEntity {
  const rawTargetDate = clean(item.targetDate);
  const qty = Number(item.quantity) || 0;
  return {
    id: item.id,
    itemName: clean(item.itemName),
    quantity: qty,
    unit: clean(item.unit) || (qty > 0 ? 'Nos' : ''),
    targetDate: isPastDateString(rawTargetDate) ? '' : rawTargetDate,
    technicalSpecs: clean(item.technicalSpecs),
    confidence: MANUAL_ENTRY_CONFIDENCE,
    category: clean(item.minorCategory),
    majorCategory: clean(item.majorCategory),
    minorCategory: clean(item.minorCategory),
  };
}

/**
 * The RFQ-level major/minor pair, derived from the line items as they are now.
 *
 * The form's own header fields are not shown in the wizard and are not updated
 * when rows are edited, deleted or re-categorized, so they can go stale (e.g.
 * "Engineering Spares - Mechanical" left over from an earlier row while the only
 * row is now Stationery). Sending that stale major with a row's minor produced an
 * "Invalid category combination" rejection. The rows are the source of truth:
 * the major is the most common row major, and the minor is only ever one that
 * belongs to it.
 */
export function deriveHeaderCategory(
  form: Pick<ManualRFQForm, 'majorCategory' | 'minorCategory'>,
  items: ReadonlyArray<Pick<ExtractedEntity, 'majorCategory' | 'minorCategory'>>
): { majorCategory: string; minorCategory: string } {
  const rowMajor =
    dominantMajorCategory(items, [ALL_CATEGORIES]) ||
    (items.some((item) => clean(item.majorCategory) === ALL_CATEGORIES) ? ALL_CATEGORIES : '');
  const majorCategory = rowMajor || clean(form.majorCategory);
  if (!majorCategory || majorCategory === ALL_CATEGORIES) {
    return { majorCategory, minorCategory: '' };
  }

  const headerMinor = clean(form.minorCategory);
  if (headerMinor && hasMinorCategory(majorCategory, headerMinor)) {
    return { majorCategory, minorCategory: headerMinor };
  }

  // The most common minor among the rows that carry this major.
  const counts = new Map<string, number>();
  items.forEach((item) => {
    const minor = clean(item.minorCategory);
    if (minor && clean(item.majorCategory) === majorCategory) {
      counts.set(minor, (counts.get(minor) || 0) + 1);
    }
  });
  let minorCategory = '';
  let best = 0;
  counts.forEach((count, minor) => {
    if (count > best) {
      minorCategory = minor;
      best = count;
    }
  });
  return { majorCategory, minorCategory };
}

/**
 * The form with its hidden RFQ-level category brought in line with its rows.
 *
 * Returns the same object when nothing changes, so it is safe to run from an
 * effect on every row change without causing a render loop. When no row has a
 * division yet there is nothing to derive from, and the header is left alone.
 */
export function syncHeaderCategory(form: ManualRFQForm): ManualRFQForm {
  if (!form.lineItems.some((item) => clean(item.majorCategory) !== '')) return form;
  // The stale header major is deliberately not offered as a fallback here.
  const next = deriveHeaderCategory(
    { majorCategory: '', minorCategory: form.minorCategory },
    form.lineItems
  );
  if (next.majorCategory === clean(form.majorCategory) && next.minorCategory === clean(form.minorCategory)) {
    return form;
  }
  return { ...form, majorCategory: next.majorCategory, minorCategory: next.minorCategory };
}

/**
 * Per-category client vendor limit: 10 in Express Mode (non-Mode-0), otherwise `baseLimit` (25).
 */
export function resolveClientVendorLimitPerCategory(
  sourcingMode: SourcingMode | null,
  notificationMode: 'normal' | 'fast' | undefined,
  baseLimit: number
): number {
  return sourcingMode !== 'mode_0' && notificationMode === 'fast'
    ? Math.min(baseLimit, 10)
    : baseLimit;
}

/**
 * Mode 3 auto-selection pool cap: 10 per line item in Express Mode, otherwise `poolLength`.
 */
export function resolveMode3AutoPoolLimit(
  notificationMode: 'normal' | 'fast' | undefined,
  lineItemCount: number,
  poolLength: number
): number {
  return notificationMode === 'fast'
    ? Math.max(lineItemCount, 1) * 10
    : poolLength;
}

/**
 * Build the POST /api/rfqs body.
 *
 * Carries no RFQ number. The server allocates it so the id follows the same
 * scheme the Java p2pservices application uses, and so two clients cannot mint
 * the same one.
 *
 * Call only on a form that has passed validateManualRFQForm; the non-null
 * assumptions below are what that validation guarantees.
 */
export function toRFQCreatePayload(
  form: ManualRFQForm,
  assignedVendors?: Array<{
    id?: string;
    name: string;
    email?: string | null;
    contactPerson?: string | null;
    phone?: string | null;
    source?: string | null;
    buyerId?: string | null;
    buyerAccountId?: string | null;
    addedByBuyerCompany?: string | null;
    vendorCategory?: 'Client List' | 'Procucev Network';
    majorCategory?: string | null;
    minorCategories?: string[] | null;
    city?: string | null;
    state?: string | null;
    location?: string | null;
    pincode?: string | null;
    matchScore?: number | null;
  }>,
  source?: RFQSource
): RFQCreatePayload {
  // Validation refuses a form with no chosen mode, so reaching this point without one is a caller error.
  if (form.sourcingMode === null) {
    throw new Error(MANUAL.sourcingModeRequired);
  }
  const items = form.lineItems.map(toExtractedEntity);
  // Derived from the rows, never a stale header paired with a row's minor.
  const header = deriveHeaderCategory(form, items);

  const normalizedCurrency = normalizeCurrencyCode(form.currency);
  const normalizedCurrencyName = !isPresetCurrencyCode(normalizedCurrency)
    ? normalizeCurrencyName(form.currencyName)
    : '';

  return {
    title: clean(form.title),
    category: header.majorCategory,
    majorCategory: header.majorCategory,
    minorCategory: header.minorCategory,
    sourcingMode: form.sourcingMode,
    notificationMode:
      form.sourcingMode === 'mode_1' || form.sourcingMode === 'mode_2' || form.sourcingMode === 'mode_3'
        ? (form.notificationMode === 'fast' ? 'fast' : 'normal')
        : 'normal',
    ...(form.sourcingMode === 'mode_3'
      ? {
          mode3ProcucevDispatchPolicy:
            form.mode3ProcucevDispatchPolicy === MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND
              ? MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND
              : MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        }
      : {}),
    status: MANUAL.defaultStatus,
    source: source || 'manual_entry',
    // Zero rather than null: the column is NOT NULL, and zero is rendered as
    // "not set" rather than as a real ceiling of nothing.
    budget: form.estimatedBudget === null ? 0 : Number(form.estimatedBudget),
    currency: normalizedCurrency,
    ...(normalizedCurrencyName ? { currencyName: normalizedCurrencyName } : {}),
    targetDeliveryDate: clean(form.targetDeliveryDate),
    deliveryLocation: clean(form.deliveryLocation),
    deliveryPincode: clean(form.deliveryPincode),
    extractedEntities: items,
    attachments: form.attachments,
    assignedVendors: assignedVendors || [],
  };
}

/**
 * Convert an extracted line item back into an editable manual row.
 *
 * The inverse of toExtractedEntity, used when the buyer extracts from an attached
 * document on the manual path. Every field stays editable afterwards: the model
 * can misread a scan, and the buyer is the one who has to stand behind the
 * numbers that reach vendors.
 *
 * A quantity of zero becomes null rather than being kept, because zero from an
 * extraction means "could not read one", not "the buyer wants none".
 *
 * Categories the document stated are KEPT even when the shared taxonomy does not
 * contain them: the row carries the document's exact major/minor, and the
 * category dropdowns prepend any such out-of-taxonomy value as a selectable
 * option (see withStoredCategory) so it renders and the buyer can keep it or
 * swap it for a taxonomy value. This fills a category for every item the
 * document categorised instead of silently dropping unknown ones.
 */
export function fromExtractedEntity(entity: ExtractedEntity): ManualRFQLineItem {
  rowCounter += 1;
  const rawMajor = clean(entity.majorCategory);
  const rawMinor = clean(entity.minorCategory) || clean(entity.category);

  let majorCategory = '';
  let minorCategory = '';

  if (hasMajorCategory(rawMajor)) {
    majorCategory = rawMajor;
    if (hasMinorCategory(rawMajor, rawMinor)) {
      minorCategory = rawMinor;
    }
  } else if (rawMinor && findMajorForMinor(rawMinor)) {
    const inferredMajor = findMajorForMinor(rawMinor);
    majorCategory = inferredMajor;
    minorCategory = rawMinor;
  } else if (rawMajor) {
    majorCategory = rawMajor;
    minorCategory = rawMinor;
  } else {
    majorCategory = '';
    minorCategory = rawMinor;
  }

  const rawTargetDate = clean(entity.targetDate);
  const targetDate = isPastDateString(rawTargetDate) ? '' : rawTargetDate;

  const rawQty = entity.quantity ?? (entity as any)?.qty ?? (entity as any)?.Quantity;
  let parsedQty: number | null = null;
  if (typeof rawQty === 'number' && Number.isFinite(rawQty) && rawQty > 0) {
    parsedQty = rawQty;
  } else if (rawQty !== null && rawQty !== undefined) {
    const cleaned = String(rawQty).replace(/,/g, '').trim().replace(/^(?:qty|quantity)?[\s:=~-]*/i, '').replace(/^\(([0-9.]+)\)/, '$1');
    const match = cleaned.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))/);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > 0) parsedQty = n;
    }
  }

  let rawUnit = clean(entity.unit || (entity as any)?.uom || (entity as any)?.unitOfMeasure || (entity as any)?.UOM || (entity as any)?.Unit);
  if (!rawUnit && rawQty) {
    const unitMatch = String(rawQty).match(/[0-9.]+\s*[-/]?\s*([a-zA-Z./]{1,15})(?:[^\w./]|$)/);
    if (unitMatch && unitMatch[1]) {
      rawUnit = unitMatch[1].trim();
    }
  }
  if (!rawUnit && entity.itemName) {
    const unitMatch = String(entity.itemName).match(/[0-9.]+\s*[-/]?\s*([a-zA-Z./]{1,15})(?:[^\w./]|$)/);
    if (unitMatch && unitMatch[1]) {
      rawUnit = unitMatch[1].trim();
    }
  }
  if (!rawUnit && (parsedQty !== null || rawQty !== null && rawQty !== undefined || clean(entity.itemName))) {
    rawUnit = 'Nos';
  }

  return {
    id: entity.id || `manual-item-${Date.now()}-${rowCounter}`,
    itemName: clean(entity.itemName),
    technicalSpecs: clean(entity.technicalSpecs),
    quantity: parsedQty,
    unit: rawUnit,
    targetDate,
    majorCategory,
    minorCategory,
  };
}

/** Add an empty row, returning a new form rather than mutating the old one. */
export function addManualRFQLineItem(form: ManualRFQForm): ManualRFQForm {
  return { ...form, lineItems: [...form.lineItems, createEmptyManualRFQLineItem()] };
}

/** Remove a row by its client-side id. */
export function removeManualRFQLineItem(form: ManualRFQForm, id: string): ManualRFQForm {
  return { ...form, lineItems: form.lineItems.filter((item) => item.id !== id) };
}

/**
 * Patch one row.
 *
 * Changing the major category clears the minor if it does not belong to the new major,
 * preventing invalid Major-Minor combinations from being dispatched to vendors.
 */
export function updateManualRFQLineItem(
  form: ManualRFQForm,
  id: string,
  patch: Partial<ManualRFQLineItem>
): ManualRFQForm {
  return {
    ...form,
    lineItems: form.lineItems.map((item) => {
      if (item.id !== id) return item;
      const next = { ...item, ...patch };
      if (patch.majorCategory !== undefined && patch.majorCategory !== item.majorCategory) {
        if (patch.minorCategory !== undefined) {
          next.minorCategory =
            patch.majorCategory && hasMinorCategory(patch.majorCategory, patch.minorCategory)
              ? patch.minorCategory
              : '';
        } else {
          // Clear previous minor category if it does not belong to the new major category
          next.minorCategory =
            patch.majorCategory && hasMinorCategory(patch.majorCategory, item.minorCategory)
              ? item.minorCategory
              : '';
        }
      }
      return next;
    }),
  };
}
