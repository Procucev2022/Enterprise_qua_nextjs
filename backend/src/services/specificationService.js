/**
 * Line item specifications as returned by the extraction model.
 *
 * The model writes the specification. This module never adds item data of its own. It
 * renders odd shapes as text, keeps a make returned on its own, drops entries vendors
 * must not see, and holds the result to the length the RFQ schema accepts.
 */

const { SPECIFICATION_CONFIG } = require('../config/constants');
const { VALIDATION_SCHEMAS } = require('../config/validationSchemas');
const { logger } = require('./loggerService');

const LOG_CATEGORY = 'SPECIFICATION';
const MAX_LENGTH = VALIDATION_SCHEMAS.createRFQLineItem.technicalSpecs.maxLength;
const {
  SEPARATOR,
  BRAND_LABEL,
  PLACEHOLDER_VALUE_PATTERN,
  LABELLED_ENTRY_PATTERN,
  INLINE_ENTRY_SPLIT_PATTERN,
} = SPECIFICATION_CONFIG;

/** True for columns a vendor must not see: prices, budgets, the incumbent supplier and buyer-internal data. */
function isPrivateColumn(label, value) {
  const {
    PRIVATE_HEADER_PATTERNS,
    INTERNAL_HEADER_PATTERN,
    VENDOR_HEADER_PATTERN,
    VENDOR_PART_HEADER_PATTERN,
    AMBIGUOUS_MONEY_HEADER_PATTERN,
    MONEY_VALUE_PATTERN,
    RATE_HEADER_PATTERN,
    TECHNICAL_RATE_PATTERN,
  } = SPECIFICATION_CONFIG;
  const key = label.toLowerCase().replace(/[^a-z0-9]/g, '');
  const mayHoldPrice =
    AMBIGUOUS_MONEY_HEADER_PATTERN.test(key) ||
    (RATE_HEADER_PATTERN.test(label) && !TECHNICAL_RATE_PATTERN.test(label));
  return (
    PRIVATE_HEADER_PATTERNS.some((pattern) => pattern.test(key)) ||
    INTERNAL_HEADER_PATTERN.test(key) ||
    (VENDOR_HEADER_PATTERN.test(key) && !VENDOR_PART_HEADER_PATTERN.test(key)) ||
    (mayHoldPrice && MONEY_VALUE_PATTERN.test(value))
  );
}

/** Render whatever shape the model returned for a specification as text. */
function toSpecificationText(raw) {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number') return String(raw);
  if (Array.isArray(raw)) return raw.map(toSpecificationText).filter(Boolean).join(SEPARATOR);
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .map(([label, value]) => {
        const text = toSpecificationText(value);
        return text ? `${label}: ${text}` : '';
      })
      .filter(Boolean)
      .join(SEPARATOR);
  }
  return '';
}

/** True unless a specification entry is a "label: value" from a column vendors must not see. */
function isShareable(entry) {
  const labelled = entry.trim().match(LABELLED_ENTRY_PATTERN);
  return !labelled || !isPrivateColumn(labelled[1], labelled[2]);
}

/** True when `term` appears as a whole word or phrase ("AT04-4P" is not in "AT04-4P-BLK"). */
function containsTerm(text, term) {
  const haystack = text.toLowerCase();
  const needle = term.toLowerCase();
  for (let from = haystack.indexOf(needle); from !== -1; from = haystack.indexOf(needle, from + 1)) {
    const before = haystack[from - 1] || ' ';
    const after = haystack[from + needle.length] || ' ';
    if (!/[a-z0-9-]/.test(before) && !/[a-z0-9-]/.test(after)) return true;
  }
  return false;
}

/**
 * Drop "label: value" entries vendors must not see, add the make when it is not already
 * there, and shorten the text (never the make) if the result is longer than the RFQ accepts.
 *
 * @param {string} specification
 * @param {string} [brand]
 * @returns {string}
 */
function finalizeSpecification(specification, brand) {
  // The model may list entries with commas too, so a private one is cut out on its own.
  const text = String(specification || '')
    .split(SEPARATOR)
    .map((part) => part.split(INLINE_ENTRY_SPLIT_PATTERN).filter(isShareable).join(', '))
    .filter(Boolean)
    .join(SEPARATOR)
    .trim();
  const make = String(brand || '').trim();
  const isNewMake = make && !PLACEHOLDER_VALUE_PATTERN.test(make) && !containsTerm(text, make);
  const suffix = isNewMake ? `${text ? SEPARATOR : ''}${BRAND_LABEL}: ${make}` : '';
  if (text.length + suffix.length <= MAX_LENGTH) return `${text}${suffix}`;

  logger.warn(
    'Line item specification exceeded the RFQ limit and was shortened',
    { maxLength: MAX_LENGTH, length: text.length + suffix.length },
    LOG_CATEGORY
  );
  return `${text.slice(0, MAX_LENGTH - suffix.length - 1).trimEnd()}…${suffix}`;
}

module.exports = {
  isPrivateColumn,
  toSpecificationText,
  finalizeSpecification,
};
