/**
 * Enterprise Frontend Input Validation Schemas
 * Single source of truth for all form validations, user input limits, and payload verification.
 */

import { UI_STRINGS, formatString } from './uiStrings';
import { logger } from './logger';
import type {
  PincodeDirectoryShard,
  PincodeLookupSourceAnswer,
  PincodeLookupSourceFailure,
  PostalServiceRecord,
} from './types';

/**
 * Shortest password accepted when an account holder changes their own password.
 *
 * Drives both the `minLength` attribute on the field and the schema rule below,
 * and mirrors PASSWORD_MIN_LENGTH in backend/src/config/validationSchemas.js, so
 * the browser hint, the client check and the server boundary all agree.
 *
 * Defined here rather than in ./constants because that module imports from this
 * one; the reverse import would be circular. It is re-exported from ./constants
 * for callers that expect to find constants there.
 */
export const PASSWORD_MIN_LENGTH = 8;

/**
 * Bounds for the one-time closing-deadline extension, in whole days. These mirror EXTENSION_MIN_DAYS and
 * EXTENSION_MAX_DAYS in backend/src/config/validationSchemas.js, so the form and the server agree.
 */
export const EXTENSION_MIN_DAYS = 1;
export const EXTENSION_MAX_DAYS = 30;

/** True for a whole number of days inside the extension range. Blank and non-numeric input is false. */
export function isWholeExtensionDays(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  const num = Number(value);
  return Number.isInteger(num) && num >= EXTENSION_MIN_DAYS && num <= EXTENSION_MAX_DAYS;
}

const extensionDaysInvalidMessage = formatString(UI_STRINGS.rfqDetails.extensionDaysInvalid, {
  min: EXTENSION_MIN_DAYS,
  max: EXTENSION_MAX_DAYS,
});

export const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

/**
 * Valid Indian GST state/UT codes (2 digits)
 */
const VALID_GST_STATE_CODES = new Set([
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10',
  '11', '12', '13', '14', '15', '16', '17', '18', '19', '20',
  '21', '22', '23', '24', '25', '26', '27', '28', '29', '30',
  '31', '32', '33', '34', '35', '36', '37', '38', '97', '99'
]);

/**
 * GSTIN Pattern: 15 characters
 * Format: 2-digit state code + 10-char PAN + entity code + Z + check character
 */
export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/i;

/**
 * Comprehensive GSTIN validation with detailed error messages.
 * Matches backend GSTIN_REGEX structural rules (state code, PAN, entity code, 'Z', and 15th alphanumeric character)
 * so structurally valid Indian GSTINs are accepted consistently across frontend and backend.
 */
export function validateGstin(gstin: unknown): { isValid: boolean; error?: string } {
  if (!gstin || typeof gstin !== 'string') {
    return { isValid: false, error: 'Please enter GSTIN' };
  }

  const clean = gstin.trim().toUpperCase().replace(/\s+/g, '');

  if (clean.length === 0) {
    return { isValid: false, error: 'Please enter GSTIN' };
  }

  if (clean.length !== 15) {
    return { isValid: false, error: 'GSTIN must contain exactly 15 characters' };
  }

  // Check state code
  const stateCode = clean.slice(0, 2);
  if (!/^\d{2}$/.test(stateCode) || !VALID_GST_STATE_CODES.has(stateCode)) {
    return { isValid: false, error: 'Please enter a valid GST state code' };
  }

  // Check PAN format (characters 3-12)
  const panPart = clean.slice(2, 12);
  if (!PAN_PATTERN.test(panPart)) {
    return { isValid: false, error: 'Invalid PAN format in GSTIN' };
  }

  // Check 13th character (entity code: 1-9 or A-Z)
  const entityCode = clean[12];
  if (!/^[1-9A-Z]$/.test(entityCode)) {
    return { isValid: false, error: 'Invalid entity code in GSTIN' };
  }

  // Check 14th character must be 'Z'
  if (clean[13] !== 'Z') {
    return { isValid: false, error: 'Invalid GSTIN format: 14th character must be Z' };
  }

  // Check 15th character (alphanumeric check digit: 0-9 or A-Z)
  const checkChar = clean[14];
  if (!/^[0-9A-Z]$/.test(checkChar)) {
    return { isValid: false, error: 'Please enter a valid GSTIN' };
  }

  return { isValid: true };
}

/**
 * Canonical Indian GST state/UT codes -> display names, plus state-name aliases -> expected codes.
 */
export const GST_STATE_CODE_MAP: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '25': 'Daman and Diu',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '28': 'Andhra Pradesh (Old)',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

const STATE_NAME_TO_GST_CODES: Record<string, string[]> = {
  'jammu and kashmir': ['01'],
  'himachal pradesh': ['02'],
  'punjab': ['03'],
  'chandigarh': ['04'],
  'uttarakhand': ['05'],
  'uttaranchal': ['05'],
  'haryana': ['06'],
  'delhi': ['07'],
  'new delhi': ['07'],
  'nct of delhi': ['07'],
  'rajasthan': ['08'],
  'uttar pradesh': ['09'],
  'bihar': ['10'],
  'sikkim': ['11'],
  'arunachal pradesh': ['12'],
  'nagaland': ['13'],
  'manipur': ['14'],
  'mizoram': ['15'],
  'tripura': ['16'],
  'meghalaya': ['17'],
  'assam': ['18'],
  'west bengal': ['19'],
  'jharkhand': ['20'],
  'odisha': ['21'],
  'orissa': ['21'],
  'chhattisgarh': ['22'],
  'madhya pradesh': ['23'],
  'gujarat': ['24'],
  'daman and diu': ['25', '26'],
  'dadra and nagar haveli': ['26'],
  'dadra and nagar haveli and daman and diu': ['26'],
  'maharashtra': ['27'],
  'andhra pradesh': ['37', '28'],
  'karnataka': ['29'],
  'goa': ['30'],
  'lakshadweep': ['31'],
  'kerala': ['32'],
  'tamil nadu': ['33'],
  'puducherry': ['34'],
  'pondicherry': ['34'],
  'andaman and nicobar islands': ['35'],
  'andaman and nicobar': ['35'],
  'telangana': ['36'],
  'ladakh': ['38'],
};

function normalizeIndianStateKey(state: string): string {
  return state
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/\s+/g, ' ');
}

export function resolveExpectedGstStateCodes(state: unknown): string[] | null {
  if (typeof state !== 'string') return null;
  const key = normalizeIndianStateKey(state);
  if (!key) return null;
  return STATE_NAME_TO_GST_CODES[key] ?? null;
}

export interface GstinCrossValidationResult {
  isValid: boolean;
  error?: string;
  badgeLabel: string;
}

/**
 * Cross-validates 15-char GSTIN against mandatory 10-char PAN and selected Indian State.
 */
export function validateGstinPanState(input: {
  gstin: unknown;
  pan: unknown;
  state?: unknown;
}): GstinCrossValidationResult {
  const formatResult = validateGstin(input.gstin);
  if (!formatResult.isValid) {
    return {
      isValid: false,
      error: formatResult.error || 'Invalid GSTIN format',
      badgeLabel: 'Invalid GSTIN',
    };
  }

  const cleanGst = String(input.gstin).trim().toUpperCase().replace(/\s+/g, '');
  const gstStateCode = cleanGst.slice(0, 2);
  const gstPanPart = cleanGst.slice(2, 12);

  const cleanPan = typeof input.pan === 'string' ? input.pan.trim().toUpperCase() : '';
  if (!cleanPan || !PAN_PATTERN.test(cleanPan) || isDummyPan(cleanPan)) {
    return {
      isValid: false,
      error: 'A valid 10-character PAN number is required to validate GSTIN.',
      badgeLabel: 'PAN Required',
    };
  }

  if (gstPanPart !== cleanPan) {
    return {
      isValid: false,
      error: `GSTIN characters 3–12 (${gstPanPart}) must match your PAN number (${cleanPan}).`,
      badgeLabel: 'PAN Mismatch',
    };
  }

  const stateName = typeof input.state === 'string' ? input.state.trim() : '';
  if (stateName) {
    const expectedCodes = resolveExpectedGstStateCodes(stateName);
    if (expectedCodes && !expectedCodes.includes(gstStateCode)) {
      const actualState = GST_STATE_CODE_MAP[gstStateCode] || 'Unknown State';
      return {
        isValid: false,
        error: `GSTIN state code ${gstStateCode} (${actualState}) does not match selected state ${stateName} (${expectedCodes[0]}).`,
        badgeLabel: 'State Mismatch',
      };
    }
  }

  return {
    isValid: true,
    badgeLabel: '✓ Valid format',
  };
}

/**
 * Quick GSTIN format check without detailed errors
 */
export function isGstValid(gstin: unknown): boolean {
  return validateGstin(gstin).isValid;
}

export const PHONE_PATTERN = /^[+]?[(]?[0-9]{1,4}[)]?[-\s./0-9]{7,15}$/;

/**
 * Indian mobile number accepted at sign-in and registration. The identity
 * database stores these normalised to +91XXXXXXXXXX, so the input must resolve
 * to exactly ten national digits beginning 6-9, optionally prefixed with
 * +91 / 0 / 91.
 */
export const INDIAN_MOBILE_PATTERN = /^(?:\+?91[-\s]?|0)?[6-9]\d{9}$/;

/**
 * Exact 10-digit Indian mobile number: exactly 10 numeric digits starting with 6, 7, 8, or 9.
 */
export const EXACT_10_DIGIT_MOBILE_PATTERN = /^[6-9]\d{9}$/;

/**
 * Normalizes input to at most 10 numeric digits, stripping non-numeric characters
 * and trimming common Indian country code prefixes (+91, 91, 0) when entered.
 */
export function sanitize10DigitMobile(value: string): string {
  let val = String(value || '').replace(/\D/g, '');
  if (val.length === 11 && val.startsWith('0')) {
    val = val.slice(1);
  } else if (val.length === 12 && val.startsWith('91')) {
    val = val.slice(2);
  }
  return val.slice(0, 10);
}

/**
 * Merges pasted clipboard text into an input's current value using its selection range,
 * avoiding native maxLength truncation before sanitization/trimming runs.
 */
export function mergePastedInputText(
  currentValue: string,
  selectionStart: number | null | undefined,
  selectionEnd: number | null | undefined,
  pastedText: string
): string {
  const start = typeof selectionStart === 'number' ? selectionStart : currentValue.length;
  const end = typeof selectionEnd === 'number' ? selectionEnd : currentValue.length;
  return currentValue.slice(0, start) + pastedText + currentValue.slice(end);
}

/**
 * Handles paste events on text/email/password inputs by trimming leading and trailing whitespace
 * after merging the pasted text with the current selection.
 */
export function applyTrimmedPaste(
  e: {
    preventDefault: () => void;
    clipboardData?: { getData: (type: string) => string } | null;
    currentTarget: { value: string; selectionStart: number | null; selectionEnd: number | null };
  },
  onValue: (nextValue: string) => void
): void {
  const pasted = e.clipboardData?.getData('text');
  if (typeof pasted !== 'string') return;
  e.preventDefault();
  onValue(
    mergePastedInputText(
      e.currentTarget.value,
      e.currentTarget.selectionStart,
      e.currentTarget.selectionEnd,
      pasted
    ).trim()
  );
}

/**
 * Handles paste events on 10-digit Indian mobile inputs by stripping non-digits
 * before applying the 10-digit cap so leading spaces never drop the 10th digit.
 */
export function applyMobilePaste(
  e: {
    preventDefault: () => void;
    clipboardData?: { getData: (type: string) => string } | null;
    currentTarget: { value: string; selectionStart: number | null; selectionEnd: number | null };
  },
  onValue: (nextDigits: string) => void
): void {
  const pasted = e.clipboardData?.getData('text');
  if (typeof pasted !== 'string') return;
  e.preventDefault();
  onValue(
    sanitize10DigitMobile(
      mergePastedInputText(
        e.currentTarget.value,
        e.currentTarget.selectionStart,
        e.currentTarget.selectionEnd,
        pasted
      )
    )
  );
}

/**
 * Validates user-entered Indian mobile numbers (accepting formatted inputs like "+91 98765 43210"
 * or "09876543210") without stripping non-numeric alphabetic mistakes, returning normalized 10-digit output.
 */
export function validateIndianMobileInput(raw: string): { isValid: boolean; normalized: string } {
  const compact = String(raw || '').trim().replace(/[\s()-]/g, '');
  if (!compact || !/^\+?\d+$/.test(compact)) {
    return { isValid: false, normalized: '' };
  }
  const normalized = sanitize10DigitMobile(compact);
  return {
    isValid: EXACT_10_DIGIT_MOBILE_PATTERN.test(normalized),
    normalized,
  };
}
export const PROCUCEV_EMAIL_PATTERN = /^[a-zA-Z0-9._%+-]+@procucev\.com$/i;
export const PROCUCEV_EMAIL_MESSAGE = 'Must be a valid Procucev corporate email address ending in @procucev.com';
export const OTP_CODE_PATTERN = /^\d{6}$/;
export const OTP_CODE_MESSAGE = 'OTP code must be exactly 6 numeric digits';

/**
 * Delivery pincode or zipcode.
 *
 * Deliberately broader than an Indian six-digit PIN: the same field carries
 * international zipcodes for export orders, which are alphanumeric and may
 * contain a space or hyphen (for example SW1A 1AA or 12345-6789). It must still
 * start with a letter or digit so a stray separator is rejected.
 */
export const PINCODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s-]{2,9}$/;

export const DUMMY_PINCODES = new Set([
  '000000', '111111', '222222', '333333', '444444',
  '555555', '666666', '777777', '888888', '999999',
  '012345', '123456', '234567', '345678', '456789', '567890',
  '654321', '765432', '876543', '987654', '098765',
  '121212', '212121', '123123', '321321', '000001', '100000',
]);

/**
 * Checks if a string is a dummy, test, or sequential PIN code
 */
export function isDummyPincode(pincode: unknown): boolean {
  if (!pincode || typeof pincode !== 'string') return false;
  const clean = pincode.trim().replace(/\s+/g, '');
  if (!clean) return false;
  if (DUMMY_PINCODES.has(clean)) return true;
  if (/^(\d)\1{5,}$/.test(clean)) return true;
  return false;
}

/**
 * Statutory identifiers on the buyer organisation profile. Each mirrors the
 * corresponding regex in backend/src/config/validationSchemas.js, which is the
 * gate that actually protects the `organization` row; these exist so the buyer is
 * told about a malformed value while typing rather than after a round trip.
 */
export const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/i;

export const DUMMY_PANS = new Set<string>(['ABCDE1234F', 'ABCPE1234F', 'AAACL1234F']);
const REPEATED_LETTER_PAN_REGEX = /^([A-Z])\1{4}[0-9]{4}\1$/;

/** True for a placeholder/sample PAN that does not represent a real business tax registration. */
export function isDummyPan(pan: unknown): boolean {
  if (!pan || typeof pan !== 'string') return false;
  const clean = pan.trim().toUpperCase();
  if (!clean) return false;
  return DUMMY_PANS.has(clean) || REPEATED_LETTER_PAN_REGEX.test(clean);
}

/**
 * The PAN to show on a statutory record: the upper-case value when it has the PAN format.
 * Any other value returns null, and the screen shows the not-applicable marker instead.
 */
export function usablePan(pan: unknown): string | null {
  if (typeof pan !== 'string') return null;
  const clean = pan.trim().toUpperCase();
  if (!PAN_PATTERN.test(clean)) return null;
  return clean;
}

const PLACEHOLDER_DERIVED_PANS = new Set(['ABCDE1234F', 'ABCPE1234F', 'AAACL1234F', 'AAMCP4349L']);
const REPEATED_LETTER_PAN_PATTERN = /^([A-Z])\1{4}[0-9]{4}\1$/;

/**
 * Extract the 10-character PAN embedded in a valid Indian GSTIN when it does
 * not match synthetic placeholder test PANs.
 */
export function derivePanFromGstin(gstin: unknown): string {
  if (typeof gstin !== 'string') return '';
  const clean = gstin.trim().toUpperCase();
  if (!GSTIN_PATTERN.test(clean)) return '';
  const candidate = clean.slice(2, 12);
  if (
    !PAN_PATTERN.test(candidate) ||
    PLACEHOLDER_DERIVED_PANS.has(candidate) ||
    REPEATED_LETTER_PAN_PATTERN.test(candidate) ||
    isDummyPan(candidate)
  ) {
    return '';
  }
  return candidate;
}

/**
 * Parse a plant location string like "Pune, Maharashtra (411001)" into
 * structured address parts so fallback accounts still hydrate city/state/pincode.
 */
export function parsePrimaryPlantLocation(location: unknown): { city: string; state: string; pincode: string } {
  if (typeof location !== 'string') return { city: '', state: '', pincode: '' };
  const trimmed = location.trim();
  if (!trimmed) return { city: '', state: '', pincode: '' };
  const pinMatch = trimmed.match(/\((\d{6})\)/);
  const pincode = pinMatch ? pinMatch[1] : '';
  const withoutPin = trimmed.replace(/\(\d{6}\)/g, '').trim();
  const parts = withoutPin.split(',').map((part) => part.trim()).filter(Boolean);
  return {
    city: parts[0] || '',
    state: parts[1] || '',
    pincode,
  };
}
export const CIN_PATTERN = /^[LUu][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/i;
export const WEBSITE_PATTERN = /^https?:\/\/[^\s/$.?#][^\s]*$/i;

/**
 * Registered-office PIN code. Narrower than PINCODE_PATTERN above, which carries
 * international delivery zipcodes: a buyer's registered address is an Indian
 * statutory address, so it is exactly six digits and cannot begin with zero.
 */
export const INDIAN_PINCODE_PATTERN = /^[1-9][0-9]{5}$/;

export interface FieldRule {
  required?: boolean;
  type?: 'string' | 'number' | 'array';
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  pattern?: RegExp;
  enum?: string[];
  message?: string;
  custom?: (val: unknown) => string | null;
}

export type FormSchema = Record<string, FieldRule>;

export const ENTERPRISE_INQUIRY_NOTES_MAX_LENGTH = 2000;

export const FORM_SCHEMAS: Record<string, FormSchema> = {
  enterpriseInquiry: {
    companyName: {
      required: true,
      type: 'string',
      minLength: 2,
      maxLength: 200,
      message: 'Company name must be 2 to 200 characters.',
    },
    email: {
      required: true,
      type: 'string',
      maxLength: 320,
      pattern: EMAIL_PATTERN,
      message: 'Enter a valid corporate email address.',
    },
    mobile: {
      required: true,
      type: 'string',
      minLength: 8,
      maxLength: 32,
      pattern: PHONE_PATTERN,
      message: 'Enter a valid mobile number including country code.',
    },
    notes: {
      required: false,
      type: 'string',
      maxLength: ENTERPRISE_INQUIRY_NOTES_MAX_LENGTH,
      message: `Internal notes must not exceed ${ENTERPRISE_INQUIRY_NOTES_MAX_LENGTH} characters.`,
    },
  },
  createInternalTask: {
    title: {
      required: true,
      type: 'string',
      minLength: 2,
      maxLength: 512,
      message: 'Task title must be between 2 and 512 characters.',
    },
    taskCategory: {
      type: 'string',
      required: false,
    },
    taskType: {
      type: 'string',
      required: false,
    },
    priority: {
      type: 'string',
      required: false,
      enum: ['Low', 'Medium', 'High', 'Critical'],
    },
    status: {
      type: 'string',
      required: false,
      enum: [
        'New',
        'Assigned',
        'In Progress',
        'Pending Approval',
        'Completed',
        'Rejected',
        'Cancelled',
        'Pending',
        'Blocked',
        'Escalated',
      ],
    },
    dueDate: {
      type: 'string',
      required: false,
    },
  },
  updateInternalTask: {
    title: {
      type: 'string',
      required: false,
      minLength: 2,
      maxLength: 512,
    },
    status: {
      type: 'string',
      required: false,
      enum: [
        'New',
        'Assigned',
        'In Progress',
        'Pending Approval',
        'Completed',
        'Rejected',
        'Cancelled',
        'Pending',
        'Blocked',
        'Escalated',
      ],
    },
    priority: {
      type: 'string',
      required: false,
      enum: ['Low', 'Medium', 'High', 'Critical'],
    },
  },
  approveInternalTask: {
    remarks: {
      type: 'string',
      required: false,
      maxLength: 2000,
    },
  },
  rejectInternalTask: {
    remarks: {
      type: 'string',
      required: false,
      maxLength: 2000,
    },
  },
  addInternalTaskActivity: {
    comment: {
      type: 'string',
      required: true,
      minLength: 1,
      maxLength: 5000,
      message: 'Comment or note cannot be blank.',
    },
  },

  /**
   * Password sign-in. The backend re-checks the same three fields and resolves
   * the account by email + mobile together, so the mobile number is a hard
   * requirement here rather than an optional contact detail.
   */
  vendorDirectoryOtpRequest: {
    email: { required: true, pattern: PROCUCEV_EMAIL_PATTERN, message: PROCUCEV_EMAIL_MESSAGE },
  },
  vendorDirectoryOtpVerify: {
    email: { required: true, pattern: PROCUCEV_EMAIL_PATTERN, message: PROCUCEV_EMAIL_MESSAGE },
    code: { required: true, pattern: OTP_CODE_PATTERN, message: OTP_CODE_MESSAGE },
  },
  loginForm: {
    email: { required: true, pattern: EMAIL_PATTERN, message: UI_STRINGS.auth.emailInvalid },
    mobile: { required: true, pattern: INDIAN_MOBILE_PATTERN, message: UI_STRINGS.auth.mobileInvalid },
    password: { required: true, message: UI_STRINGS.auth.passwordRequired },
  },

  /**
   * Self-service password change. No email field: the account is resolved from
   * the session token server-side, so the form only ever collects the credential
   * proof and the replacement. `minLength` matches PASSWORD_MIN_LENGTH and the
   * backend's `changePassword` schema, so all three agree on the boundary.
   */
  changePasswordForm: {
    newPassword: {
      required: true,
      minLength: PASSWORD_MIN_LENGTH,
      message: UI_STRINGS.accountSecurity.weakPasswordMessage,
    },
    verificationCode: {
      required: false,
      message: UI_STRINGS.accountSecurity.verificationCodeRequired,
    },
    currentPassword: {
      required: false,
      message: UI_STRINGS.accountSecurity.currentPasswordRequired,
    },
  },

  rfqIngestion: {
    title: { required: true, minLength: 3, maxLength: 200, message: 'Title must be between 3 and 200 characters' },
    category: { required: true, message: 'Category selection is required' },
    // Optional: a document that prices nothing yields no figure, and a required
    // budget forced the buyer to invent a ceiling that vendors would then quote
    // against. Zero is accepted and rendered as "not set" rather than as ₹0.
    budget: { required: false, type: 'number', min: 0, message: 'Estimated budget cannot be negative' },
    targetDeliveryDate: { required: true, message: 'Target delivery date is required' },
    // Both delivery fields are mandatory. Vendors rate freight on the destination
    // and its pincode, so quotes raised without them are not comparable against
    // quotes that have them, and the buyer cannot resolve the difference later.
    deliveryLocation: {
      required: true,
      minLength: 3,
      maxLength: 200,
      message: UI_STRINGS.rfqExtraction.deliveryLocationSchemaMessage,
    },
    deliveryPincode: {
      required: true,
      pattern: PINCODE_PATTERN,
      message: UI_STRINGS.rfqExtraction.deliveryPincodeInvalidMessage,
    },
  },

  vendorQualification: {
    companyName: { required: true, minLength: 2, maxLength: 150, message: 'Company legal name is required' },
    corporateEmail: { required: true, pattern: EMAIL_PATTERN, message: 'Please provide a valid corporate email' },
    contactPhone: { required: false, pattern: PHONE_PATTERN, message: 'Please provide a valid phone number' },
    gstin: { required: false, pattern: GSTIN_PATTERN, message: 'GSTIN format must be valid (15 alphanumeric characters)' },
    category: { required: true, message: 'Primary industry category is required' },
  },

  quotationForm: {
    unitPrice: { required: true, type: 'number', min: 0.01, message: 'Unit price must be greater than zero' },
    totalPrice: { required: true, type: 'number', min: 0.01, message: 'Total price must be greater than zero' },
    leadTimeDays: { required: true, type: 'number', min: 1, message: 'Lead time must be at least 1 day' },
    paymentTerms: { required: true, minLength: 2, message: 'Payment terms are required' },
  },

  /**
   * Buyer organisation profile form.
   *
   * Only the legal entity name is required, matching the server: the endpoint
   * patches whatever is supplied and leaves the rest of the stored record alone,
   * so a buyer can fill the profile in over several visits. The optional fields
   * are still format-checked whenever they carry a value, which the old Angular
   * screen did for GSTIN alone.
   */
  buyerProfile: {
    companyName: { required: true, minLength: 2, maxLength: 255, message: UI_STRINGS.buyerProfile.companyNameRequired },
    panNumber: { required: false, pattern: PAN_PATTERN, message: UI_STRINGS.buyerProfile.panInvalid },
    gstNumber: { required: false, pattern: GSTIN_PATTERN, message: UI_STRINGS.buyerProfile.gstInvalid },
    cinNumber: { required: false, pattern: CIN_PATTERN, message: UI_STRINGS.buyerProfile.cinInvalid },
    website: { required: false, pattern: WEBSITE_PATTERN, message: UI_STRINGS.buyerProfile.websiteInvalid },
    pincode: { required: false, pattern: INDIAN_PINCODE_PATTERN, message: UI_STRINGS.buyerProfile.pincodeInvalid },
  },

  buyerAccount: {
    name: { required: true, minLength: 2, message: 'Full name is required' },
    email: { required: true, pattern: EMAIL_PATTERN, message: 'Valid corporate email required' },
    department: { required: true, message: 'Department is required' },
    approvalLimit: { required: false, type: 'number', min: 0, message: 'Approval limit cannot be negative' },
  },

  vendorRatingRevision: {
    revisedScore: { required: true, type: 'number', min: 0, max: 100, message: 'Score must be between 0 and 100' },
    revisionReason: { required: true, minLength: 5, maxLength: 500, message: 'Revision reason must be between 5 and 500 characters' },
  },

  cryptoEncryption: {
    plaintext: { required: true, minLength: 1, message: 'Plaintext data is required for encryption' },
    secretKey: { required: false, minLength: 8, message: 'Encryption key must be at least 8 characters' },
  },

  cryptoDecryption: {
    ciphertext: { required: true, minLength: 1, message: 'Ciphertext is required for decryption' },
    iv: { required: true, minLength: 12, message: 'Initialization vector is required' },
    authTag: { required: true, minLength: 16, message: 'Authentication tag is required' },
  },

  ticketCreateForm: {
    subject: { required: true, minLength: 3, message: 'Ticket subject must be at least 3 characters.' },
  },

  ticketEscalateForm: {
    escalatedTo: { required: true, minLength: 2, message: 'Escalation target or manager name is required.' },
    reason: { required: true, minLength: 3, message: 'Reason for escalation is required.' },
  },

  approvalActionForm: {
    action: { required: true, message: 'Action is required.' },
    password: { required: true, minLength: 1, message: 'Approver password is required.' },
  },

  approvalSendOtpForm: {
    approverName: { required: true, minLength: 1, message: 'Approver name is required.' },
  },

  registrationActionForm: {
    action: { required: true, message: 'Action is required.' },
  },

  buyerRegistrationForm: {
    fullName: { required: true, minLength: 1, message: 'Full Name is required.' },
    companyName: { required: true, minLength: 1, message: 'Company Name is required.' },
    gstNumber: { required: true, pattern: GSTIN_PATTERN, message: UI_STRINGS.auth.gstinInvalid },
    pincode: { required: true, pattern: /^[1-9][0-9]{5}$/, message: 'PIN Code must be 6 digits and cannot start with 0.' },
    city: { required: true, minLength: 1, message: 'City is required.' },
    state: { required: true, minLength: 1, message: 'State is required.' },
    email: { required: true, pattern: EMAIL_PATTERN, message: UI_STRINGS.auth.emailInvalid },
    mobile: { required: true, pattern: EXACT_10_DIGIT_MOBILE_PATTERN, message: UI_STRINGS.auth.mobileInvalid },
    password: { required: true, minLength: PASSWORD_MIN_LENGTH, message: UI_STRINGS.auth.passwordTooShort },
  },

  extendRFQ: {
    days: {
      required: true,
      type: 'number',
      custom: (val: unknown) => (isWholeExtensionDays(val) ? null : extensionDaysInvalidMessage),
      message: extensionDaysInvalidMessage,
    },
  },

  actionCenterCommunicationSend: {
    message: {
      required: true,
      minLength: 1,
      maxLength: 5000,
      message: UI_STRINGS.actionCenter.communicationModal.validationMessageRequired,
    },
    recipientPhone: {
      required: false,
      pattern: INDIAN_MOBILE_PATTERN,
      message: UI_STRINGS.actionCenter.communicationModal.validationPhoneRequired,
    },
  },
};


/**
 * Universal Form Data Validator
 * Validates form state against centralized schemas and returns field-level error messages.
 */
export function validateFormData(schema: FormSchema, data: Record<string, unknown>): {
  isValid: boolean;
  fieldErrors: Record<string, string>;
} {
  const fieldErrors: Record<string, string> = {};

  if (!schema) {
    return { isValid: true, fieldErrors: {} };
  }

  for (const [field, rule] of Object.entries(schema)) {
    const value = data[field];

    // Required check
    if (rule.required && (value === undefined || value === null || value === '')) {
      fieldErrors[field] = rule.message || `${field} is required`;
      continue;
    }

    if (value !== undefined && value !== null && value !== '') {
      // Custom validation check
      if (rule.custom) {
        const customErr = rule.custom(value);
        if (customErr) {
          fieldErrors[field] = customErr;
          continue;
        }
      }

      // Numeric check
      if (rule.type === 'number') {
        const num = Number(value);
        if (isNaN(num)) {
          fieldErrors[field] = rule.message || `${field} must be a number`;
          continue;
        }
        if (rule.min !== undefined && num < rule.min) {
          fieldErrors[field] = rule.message || `${field} must be at least ${rule.min}`;
          continue;
        }
        if (rule.max !== undefined && num > rule.max) {
          fieldErrors[field] = rule.message || `${field} cannot exceed ${rule.max}`;
          continue;
        }
      } else if (rule.type === 'string' || typeof value === 'string') {
        const str = String(value).trim();
        if (rule.minLength && str.length < rule.minLength) {
          fieldErrors[field] = rule.message || `${field} must be at least ${rule.minLength} characters`;
          continue;
        }
        if (rule.maxLength && str.length > rule.maxLength) {
          fieldErrors[field] = rule.message || `${field} cannot exceed ${rule.maxLength} characters`;
          continue;
        }
        if (rule.pattern && !rule.pattern.test(str)) {
          fieldErrors[field] = rule.message || `${field} format is invalid`;
          continue;
        }
      }
    }
  }

  return {
    isValid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
  };
}

export interface PostOfficeDetail {
  Name: string;
  Description?: string | null;
  BranchType?: string;
  DeliveryStatus?: string;
  Circle?: string;
  District: string;
  Division?: string;
  Region?: string;
  State: string;
  Country?: string;
  Pincode?: string;
}

export interface PincodeValidationResult {
  isValid: boolean;
  /**
   * True when neither the live postal service nor the bundled India Post directory could check the PIN.
   * The PIN has passed the format and dummy checks but is neither confirmed nor rejected:
   * `isValid` is false, so no form shows it as verified or fills the location from it. Forms show
   * `message` as a notice, not an error, and let the user continue with the location entered by
   * hand, so an outage of that third-party service never blocks an RFQ, a registration or a profile.
   */
  unverified?: boolean;
  message?: string;
  postOffices?: PostOfficeDetail[];
}

/**
 * Where the browser looks up an Indian PIN code. The live postal service (api.postalpincode.in) answers
 * first. When it cannot be used, for example while its TLS certificate is expired, the copy of the India
 * Post directory bundled with the frontend answers instead: public/pincodes, one JSON file per first three
 * digits, built by scripts/generate-pincode-directory.cjs.
 */
const POSTAL_PINCODE_LOOKUP = {
  baseUrl: 'https://api.postalpincode.in/pincode',
  timeoutMs: 6000,
  /** At most one warning per interval reaches the logs while the live service is failing (ms). */
  warningIntervalMs: 60 * 1000,
  directoryBaseUrl: '/pincodes',
  /** Each directory file holds every PIN that starts with the same digits, this many of them. */
  directoryPrefixLength: 3,
  /** The directory file layout this code reads (the `format` field of each file). */
  directoryFormat: 1,
  directoryTimeoutMs: 5000,
} as const;

let lastPostalServiceWarningAt = 0;

/** True for a bundled PIN directory file in the layout this code reads. */
export function isPincodeDirectoryShard(value: unknown): value is PincodeDirectoryShard {
  if (!value || typeof value !== 'object') return false;
  const shard = value as Partial<PincodeDirectoryShard>;
  return (
    shard.format === POSTAL_PINCODE_LOOKUP.directoryFormat &&
    Array.isArray(shard.districts) &&
    Array.isArray(shard.states) &&
    typeof shard.pins === 'object' &&
    shard.pins !== null
  );
}

/** Entry `index` of a name table in a directory file, or '' for an unknown (-1) or missing entry. */
function directoryName(table: unknown[], index: unknown): string {
  const name = typeof index === 'number' ? table[index] : undefined;
  return typeof name === 'string' ? name : '';
}

/**
 * The post offices a bundled directory file lists for `pin`, in the shape the live service returns them,
 * or null when the file does not list the PIN. Malformed entries are skipped.
 */
export function readPincodeDirectoryShard(shard: PincodeDirectoryShard, pin: string): PostOfficeDetail[] | null {
  const entries: unknown = Object.prototype.hasOwnProperty.call(shard.pins, pin) ? shard.pins[pin] : null;
  if (!Array.isArray(entries)) return null;
  return entries.flatMap((entry: unknown): PostOfficeDetail[] => {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[0]) return [];
    return [
      {
        Name: entry[0],
        District: directoryName(shard.districts, entry[1]),
        State: directoryName(shard.states, entry[2]),
        Country: 'India',
        Pincode: pin,
      },
    ];
  });
}

/** GETs a JSON document. The time limit covers the request and the body; a failed request throws. */
async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<{ ok: boolean; status: number; data?: unknown }> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, status: response.status, data: await response.json() };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/** The error name and message of a failed request, for the logs. */
function requestFailureDetails(error: unknown): Record<string, unknown> {
  return {
    errorName: error instanceof Error ? error.name : 'UnknownError',
    errorMessage: error instanceof Error ? error.message : String(error),
  };
}

/** Asks the live postal service. It answers unless it cannot be reached or replies with something unusable. */
async function lookupLivePostalService(pin: string): Promise<PincodeLookupSourceAnswer<PincodeValidationResult>> {
  try {
    const reply = await fetchJsonWithTimeout(`${POSTAL_PINCODE_LOOKUP.baseUrl}/${pin}`, POSTAL_PINCODE_LOOKUP.timeoutMs);
    if (!reply.ok) return { answered: false, reason: 'HTTP_ERROR', details: { status: reply.status } };
    if (!Array.isArray(reply.data)) return { answered: false, reason: 'UNEXPECTED_RESPONSE' };
    const [record] = reply.data as Array<PostalServiceRecord | null>;
    if (record?.Status === 'Success') {
      return { answered: true, result: { isValid: true, postOffices: (record.PostOffice || []) as PostOfficeDetail[] } };
    }
    return { answered: true, result: { isValid: false, message: UI_STRINGS.pincodeVerification.notFound } };
  } catch (error) {
    // An expired or untrusted TLS certificate, a blocked request, a timeout or no network at all:
    // the browser reports each of them as a failed fetch.
    return { answered: false, reason: 'REQUEST_FAILED', details: requestFailureDetails(error) };
  }
}

/**
 * Looks the PIN up in the bundled India Post directory. A file that does not list the PIN is a definite
 * "not found"; a missing or unreadable file decides nothing.
 */
async function lookupPincodeDirectory(pin: string): Promise<PincodeLookupSourceAnswer<PincodeValidationResult>> {
  const fileName = `${pin.slice(0, POSTAL_PINCODE_LOOKUP.directoryPrefixLength)}.json`;
  try {
    const reply = await fetchJsonWithTimeout(
      `${POSTAL_PINCODE_LOOKUP.directoryBaseUrl}/${fileName}`,
      POSTAL_PINCODE_LOOKUP.directoryTimeoutMs
    );
    if (!reply.ok) return { answered: false, reason: 'HTTP_ERROR', details: { status: reply.status } };
    if (!isPincodeDirectoryShard(reply.data)) return { answered: false, reason: 'UNEXPECTED_RESPONSE' };
    const postOffices = readPincodeDirectoryShard(reply.data, pin);
    return postOffices
      ? { answered: true, result: { isValid: true, postOffices } }
      : { answered: true, result: { isValid: false, message: UI_STRINGS.pincodeVerification.notFound } };
  } catch (error) {
    return { answered: false, reason: 'REQUEST_FAILED', details: requestFailureDetails(error) };
  }
}

/**
 * Logs, at most once a minute, that the live postal service failed and what the bundled directory did
 * instead. The browser calls the service directly, so the backend never sees these failures.
 */
function reportLivePostalServiceFailure(
  live: PincodeLookupSourceFailure,
  directory: PincodeLookupSourceAnswer<PincodeValidationResult>
): void {
  const now = Date.now();
  if (now - lastPostalServiceWarningAt < POSTAL_PINCODE_LOOKUP.warningIntervalMs) return;
  lastPostalServiceWarningAt = now;
  logger.warn(
    directory.answered
      ? 'Postal PIN code service could not be used; the PIN was checked against the bundled India Post directory'
      : 'Postal PIN code service could not be used; the PIN was checked for format only',
    {
      reason: live.reason,
      service: POSTAL_PINCODE_LOOKUP.baseUrl,
      ...live.details,
      directory: directory.answered
        ? { found: directory.result.isValid }
        : { reason: directory.reason, ...directory.details },
    },
    'PINCODE_VERIFICATION'
  );
}

/** The result when no source could check the PIN: forms show it as a notice and let the user continue. */
function pincodeUnverified(): PincodeValidationResult {
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  return {
    isValid: false,
    unverified: true,
    message: offline ? UI_STRINGS.pincodeVerification.unverifiedOffline : UI_STRINGS.pincodeVerification.unverified,
  };
}

/**
 * Validates an Indian PIN code's format, then looks it up: the live postal service first, and the bundled
 * India Post directory when that service cannot be used.
 */
export async function validatePincode(
  pincode: string,
  isIndianFormat: boolean = true
): Promise<PincodeValidationResult> {
  const pin = (pincode || '').trim();
  if (!pin) {
    return { isValid: false, message: 'PIN code is required' };
  }

  // International postal codes allowed if not 6-digit number or explicitly non-Indian
  if (!isIndianFormat || !/^\d+$/.test(pin)) {
    if (PINCODE_PATTERN.test(pin)) {
      return { isValid: true };
    }
    return { isValid: false, message: 'Invalid postal code format' };
  }

  // Format check for Indian 6-digit PIN code
  if (!INDIAN_PINCODE_PATTERN.test(pin)) {
    return {
      isValid: false,
      message: 'PIN Code must be 6 digits and cannot start with 0',
    };
  }

  // Dummy PIN code detection
  if (isDummyPincode(pin)) {
    return {
      isValid: false,
      message: 'Invalid test or sequential PIN code. Enter a valid postal code.',
    };
  }

  const live = await lookupLivePostalService(pin);
  if (live.answered) return live.result;
  const directory = await lookupPincodeDirectory(pin);
  reportLivePostalServiceFailure(live, directory);
  return directory.answered ? directory.result : pincodeUnverified();
}

/**
 * City and state from the postal office records returned for a PIN code.
 *
 * Both fields are '' when no office record is available, so the caller leaves them blank. They are never guessed from
 * the PIN digits. An office whose Pincode matches the requested PIN is preferred over the first record.
 */
export function resolveCityAndStateFromPostalResult(
  pincode: string,
  offices?: PostOfficeDetail[]
): { city: string; state: string } {
  if (!offices || offices.length === 0) return { city: '', state: '' };
  const office = offices.find((candidate) => candidate.Pincode === pincode) ?? offices[0];
  const city = office.District || office.Division || office.Circle || office.Name || '';
  const state = office.State || '';
  return { city, state };
}

/**
 * The city and state from resolveCityAndStateFromPostalResult, joined as "City, State" for a single location field.
 */
export function resolveLocationFromPostalResult(
  pincode: string,
  offices?: PostOfficeDetail[]
): string {
  const { city, state } = resolveCityAndStateFromPostalResult(pincode, offices);
  return [city, state].filter(Boolean).join(', ');
}

/**
 * Checks whether a manually edited delivery location still matches the city/district/post-office
 * resolved for a validated Indian pincode.
 */
export function doesLocationMatchPostOffices(
  location: string,
  offices?: PostOfficeDetail[]
): { matches: boolean; expectedLocation?: string } {
  if (!offices || offices.length === 0) return { matches: true };
  const normalizedLocation = (location || '').trim().toLowerCase();
  if (!normalizedLocation) return { matches: true };

  const primary = offices[0];
  const expectedLocation = [primary?.District, primary?.State].filter(Boolean).join(', ');

  const cityTokens = new Set<string>();
  const stateTokens = new Set<string>();
  offices.forEach((office) => {
    [office.District, office.Division, office.Name, office.Region].forEach((token) => {
      const cleaned = (token || '').trim().toLowerCase();
      if (cleaned.length >= 3) cityTokens.add(cleaned);
    });
    const state = (office.State || '').trim().toLowerCase();
    if (state.length >= 3) stateTokens.add(state);
  });

  if (cityTokens.size > 0) {
    if (Array.from(cityTokens).some((token) => normalizedLocation.includes(token))) {
      return { matches: true };
    }
    return { matches: false, expectedLocation: expectedLocation || undefined };
  }

  if (Array.from(stateTokens).some((state) => normalizedLocation.includes(state))) {
    return { matches: true };
  }
  return { matches: false, expectedLocation: expectedLocation || undefined };
}

/** Public vendor directory search/filter query parameter limits. */
export const PUBLIC_VENDOR_QUERY_SCHEMA = {
  search: { maxLength: 200 },
  category: { maxLength: 200 },
  state: { maxLength: 100 },
  pageSize: { min: 1, max: 100 },
  page: { min: 1 },
  minRating: { min: 0, max: 5 },
  verifiedOnly: { type: 'boolean' },
} as const;

/** Authenticated vendor directory search and pagination limits (mirrors backend vendorDirectoryQuery). */
export const VENDOR_DIRECTORY_QUERY_SCHEMA = {
  search: { maxLength: 2500 },
  page: { min: 1 },
  pageSize: { min: 1, max: 200 },
} as const;

/**
 * Values the database overload experiment accepts from the MOCK_DB_OVERLOAD build variable and the
 * `?MOCK_DB_OVERLOAD=` query parameter, compared after trimming and lower-casing. Other values are ignored.
 */
export const MOCK_DB_OVERLOAD_SWITCH_SCHEMA = {
  enabledValues: ['true'],
  disabledValues: ['false'],
} as const;

/** Indian states list for the public vendor directory state filter. */
export const INDIAN_STATES: readonly string[] = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh',
  'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jharkhand',
  'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur',
  'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab',
  'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry',
];

/** Vendor directory login passkey validation boundaries. */
export const VENDOR_DIRECTORY_AUTH_SCHEMA = {
  passkey: { minLength: 1, maxLength: 100 },
} as const;


/** Payment dues communication validation schemas */
export const PAYMENT_DUES_COMMUNICATION_SCHEMA = {
  email: {
    recipientEmail: { minLength: 5, maxLength: 255, pattern: EMAIL_PATTERN },
    subject: { minLength: 3, maxLength: 255 },
    message: { minLength: 5, maxLength: 5000 },
  },
  message: {
    message: { minLength: 5, maxLength: 5000 },
  },
  whatsapp: {
    phone: { minLength: 8, maxLength: 20 },
    message: { minLength: 5, maxLength: 5000 },
  },
  acknowledgement: {
    acknowledgementStatus: {
      allowed: [
        'Not Notified',
        'Notification Sent',
        'Delivery Pending',
        'Delivered',
        'Acknowledgement Pending',
        'Acknowledged',
        'Failed',
      ],
    },
    notes: { maxLength: 2000 },
  },
} as const;

/** Action Center Activity Log validation schema */
export const ACTIVITY_LOG_SCHEMA = {
  channel: {
    allowed: ['CALL', 'EMAIL', 'SMS', 'WHATSAPP'] as const,
  },
  subject: {
    minLength: 1,
    maxLength: 255,
  },
  message: {
    minLength: 1,
    maxLength: 5000,
  },
  callOutcome: {
    allowed: ['Connected', 'Left Voicemail', 'Busy', 'No Answer', 'Wrong Number'] as const,
  },
  followupPriority: {
    allowed: ['Low', 'Medium', 'High', 'Critical'] as const,
  },
} as const;


/** Internal task validation schema */
export const INTERNAL_TASK_SCHEMA = {
  title: { minLength: 2, maxLength: 512 },
  description: { maxLength: 5000 },
  notes: { maxLength: 2000 },
  creditQuantity: { min: 0 },
} as const;
/** Account Document Upload validation schema */
export const ACCOUNT_DOCUMENT_UPLOAD_SCHEMA = {
  documentName: { minLength: 1, maxLength: 255 },
  category: {
    allowed: [
      'Registration',
      'Company Profile',
      'GST',
      'PAN',
      'RFQ',
      'Quotation',
      'Other',
    ] as const,
  },
  description: { maxLength: 2000 },
  maxFileSize: 25 * 1024 * 1024,
  allowedExtensions: ['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx', '.xls', '.xlsx'] as const,
} as const;

/** Seller Add Quote Credits validation schema */
export const SELLER_ADD_QUOTE_CREDITS_SCHEMA = {
  amount: { min: 1, max: 5 },
  reason: { maxLength: 1000 },
} as const;

/**
 * Buyer credit approval request limits. Approver and initiator names are not listed here,
 * so no person's name is hardcoded in the validation rules.
 */
export const BUYER_CREDIT_APPROVAL_REQUEST_SCHEMA = {
  amount: { min: 1 },
  reason: { maxLength: 1000 },
} as const;

/** Positive amount with at most 2 digits after the decimal point (e.g. 855, 855.5, 855.55) */
export const TWO_DECIMAL_AMOUNT_PATTERN = /^\d+(?:\.\d{1,2})?$/;

/** Returns true when value is a finite positive number with up to 2 decimal places. */
export function isValidTwoDecimalPositiveAmount(value: string | number | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const trimmed = String(value).trim();
  if (!trimmed) return false;
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) return false;
  return TWO_DECIMAL_AMOUNT_PATTERN.test(trimmed);
}

/** Parses a validated two-decimal amount into a rounded numeric value, or 0 if invalid. */
export function parseTwoDecimalAmount(value: string | number | null | undefined): number {
  if (!isValidTwoDecimalPositiveAmount(value)) return 0;
  return Math.round(Number(String(value).trim()) * 100) / 100;
}

/** Offline Payment Proof Upload validation schema */
export const OFFLINE_PAYMENT_UPLOAD_SCHEMA = {
  maxFileSize: 10 * 1024 * 1024, // 10MB
  allowedMimeTypes: ['image/jpeg', 'image/png', 'image/jpg'],
  allowedExtensions: ['.jpg', '.jpeg', '.png'],
} as const;

/** Offline Payment Amount validation schema */
export const OFFLINE_PAYMENT_REQUEST_SCHEMA = {
  minAmount: 0.01,
  maxAmount: 100000000,
  maxDecimalPlaces: 2,
  amountPattern: TWO_DECIMAL_AMOUNT_PATTERN,
} as const;

const OFFLINE_PAYMENT_MODE_MAP: Record<string, { targetMode: string; subscriptionMode: string }> = {
  'mode 1': { targetMode: 'Mode 1', subscriptionMode: 'mode_1' },
  mode_1: { targetMode: 'Mode 1', subscriptionMode: 'mode_1' },
  version_1: { targetMode: 'Mode 1', subscriptionMode: 'mode_1' },
  v1: { targetMode: 'Mode 1', subscriptionMode: 'mode_1' },
  'mode 2': { targetMode: 'Mode 2', subscriptionMode: 'mode_2' },
  mode_2: { targetMode: 'Mode 2', subscriptionMode: 'mode_2' },
  version_2: { targetMode: 'Mode 2', subscriptionMode: 'mode_2' },
  v2: { targetMode: 'Mode 2', subscriptionMode: 'mode_2' },
  'mode 3': { targetMode: 'Mode 3', subscriptionMode: 'mode_3' },
  mode_3: { targetMode: 'Mode 3', subscriptionMode: 'mode_3' },
  version_3: { targetMode: 'Mode 3', subscriptionMode: 'mode_3' },
  v3: { targetMode: 'Mode 3', subscriptionMode: 'mode_3' },
  'connect model': { targetMode: 'Connect Model', subscriptionMode: 'connect' },
  connect: { targetMode: 'Connect Model', subscriptionMode: 'connect' },
  'select model': { targetMode: 'Select Model', subscriptionMode: 'select' },
  select: { targetMode: 'Select Model', subscriptionMode: 'select' },
};

/**
 * Resolves a UI target mode selection into canonical `{ targetMode, subscriptionMode }`
 * or null when missing/invalid.
 */
export function resolveOfflineTargetMode(
  rawMode?: string | null
): { targetMode: string; subscriptionMode: string } | null {
  if (!rawMode) return null;
  const key = rawMode.trim().toLowerCase().replace(/\s+/g, ' ');
  return OFFLINE_PAYMENT_MODE_MAP[key] || null;
}

const BUYER_PLAN_BY_SUBSCRIPTION_MODE: Record<string, 'free_trial' | 'version_1' | 'version_2' | 'version_3'> = {
  mode_0: 'free_trial',
  mode_1: 'version_1',
  mode_2: 'version_2',
  mode_3: 'version_3',
};

/**
 * Maps a canonical subscriptionMode/mode string ('mode_3', 'Mode 3', 'version_3', etc.)
 * to a buyer subscriptionPlan identifier, or null when not a recognized mode.
 */
export function resolveBuyerPlanFromSubscriptionMode(
  rawMode?: string | null
): 'free_trial' | 'version_1' | 'version_2' | 'version_3' | null {
  if (!rawMode) return null;
  const key = rawMode.trim().toLowerCase().replace(/\s+/g, ' ');
  if (key === 'free_trial' || key === 'mode 0' || key === 'mode_0') return BUYER_PLAN_BY_SUBSCRIPTION_MODE.mode_0;
  if (key === 'version_1' || key === 'mode 1' || key === 'mode_1') return BUYER_PLAN_BY_SUBSCRIPTION_MODE.mode_1;
  if (key === 'version_2' || key === 'mode 2' || key === 'mode_2') return BUYER_PLAN_BY_SUBSCRIPTION_MODE.mode_2;
  if (key === 'version_3' || key === 'mode 3' || key === 'mode_3') return BUYER_PLAN_BY_SUBSCRIPTION_MODE.mode_3;
  return null;
}

/** Request Vendor Evaluation validation schema */
export const REQUEST_VENDOR_EVALUATION_SCHEMA = {
  notes: { maxLength: 1000 },
} as const;

/** Admin Infrastructure & Account Control creation schema */
export const ADMIN_ACCOUNT_CREATE_SCHEMA: FormSchema = {
  role: {
    required: true,
    type: 'string',
    enum: ['buyer', 'vendor'],
    message: 'Select a valid portal role (buyer or vendor).',
  },
  email: {
    required: true,
    type: 'string',
    maxLength: 320,
    pattern: EMAIL_PATTERN,
    message: 'Enter a valid corporate email address.',
  },
  phone: {
    required: true,
    type: 'string',
    minLength: 8,
    maxLength: 32,
    pattern: PHONE_PATTERN,
    message: 'Enter a valid mobile / phone number (e.g. +919876543210).',
  },
  companyName: {
    required: false,
    type: 'string',
    minLength: 2,
    maxLength: 200,
    message: 'Company name must be 2 to 200 characters.',
  },
  name: {
    required: false,
    type: 'string',
    maxLength: 150,
    message: 'Contact name must not exceed 150 characters.',
  },
  address: {
    required: false,
    type: 'string',
    maxLength: 500,
    message: 'Address must not exceed 500 characters.',
  },
  password: {
    required: false,
    type: 'string',
    minLength: 8,
    maxLength: 128,
    message: 'Password must be 8 to 128 characters.',
  },
};

// ==============================================================================
// HISTORICAL PO DUMP (Step 3 of the vendor ingestion wizard)
// ==============================================================================
// Only two columns are mandatory: Vendor/Supplier Name (or Vendor Code) and
// Item Description/Short Text/Material Description. Specifications and all other
// PO columns are optional. The server applies the same rule in
// backend/src/config/validationSchemas.js (poLineItemRow).

/** The parsed PO row fields a line must carry before it is accepted. */
export const PO_DUMP_REQUIRED_FIELDS = ['vendorIdentifier', 'itemName'] as const;

export type PoDumpRequiredField = (typeof PO_DUMP_REQUIRED_FIELDS)[number];

/**
 * Header aliases that satisfy each required column. Headers are compared with spaces and
 * punctuation removed, and a header matches when it equals an alias or contains one.
 */
export const PO_DUMP_REQUIRED_HEADER_ALIASES: Record<PoDumpRequiredField, readonly string[]> = {
  vendorIdentifier: [
    'vendorname', 'vendorsuppliername', 'vendoridentifier', 'suppliername', 'companyname',
    'vendorcode', 'suppliercode', 'vendorid', 'supplierid', 'vendor', 'supplier',
  ],
  itemName: [
    'itemdescription', 'shorttext', 'materialdescription', 'lineitemdescription', 'itemnameanddescription',
    'itemname', 'productdescription', 'productname', 'servicedescription', 'lineitem', 'description',
    'material', 'service', 'item',
  ],
};

function cleanPoDumpHeader(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function poDumpFieldLabel(field: PoDumpRequiredField): string {
  const labels = UI_STRINGS.vendorPoIngestion.poDump;
  return field === 'vendorIdentifier' ? labels.fieldVendor : labels.fieldDescription;
}

/** Labels of the required columns that no header in the sheet satisfies. */
export function findMissingPoDumpHeaders(headerKeys: readonly string[]): string[] {
  const cleaned = headerKeys.map(cleanPoDumpHeader).filter((header) => header.length > 0);
  return PO_DUMP_REQUIRED_FIELDS.filter(
    (field) =>
      !cleaned.some((header) =>
        PO_DUMP_REQUIRED_HEADER_ALIASES[field].some((alias) => header === alias || header.includes(alias))
      )
  ).map(poDumpFieldLabel);
}

/** Labels of the required fields a parsed row lacks. An empty list means the row is complete. */
export function findMissingPoDumpFields(row: Partial<Record<PoDumpRequiredField, string>>): string[] {
  return PO_DUMP_REQUIRED_FIELDS.filter((field) => String(row[field] ?? '').trim() === '').map(poDumpFieldLabel);
}
