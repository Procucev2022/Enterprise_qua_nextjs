const {
  INDIAN_STATES_AND_CITIES,
  extractIndianAddressLocation,
  looksLikeCombinedAddress,
} = require('../config/constants');
const { logger } = require('./loggerService');

// Known test/dummy pincodes and sequences that should be rejected
const DUMMY_PINCODE_SET = new Set([
  '000000', '111111', '222222', '333333', '444444',
  '555555', '666666', '777777', '888888', '999999',
  '012345', '123456', '234567', '345678', '456789', '567890',
  '654321', '765432', '876543', '987654', '098765',
  '121212', '212121', '123123', '321321', '000001', '100000',
]);

const POSTAL_API_TIMEOUT_MS = 6000;
const POSTAL_CACHE_MAX_ENTRIES = 500;
const postalLookupCache = new Map();
const inFlightPostalRequests = new Map();

/**
 * Canonical primary city + head-office PIN code for every Indian state/UT.
 * Used as a deterministic fallback when only a state is supplied and the live
 * postal API is unreachable or returns no post-office records.
 */
const STATE_PRIMARY_LOCATION = Object.freeze({
  'Andhra Pradesh': { city: 'Visakhapatnam', pincode: '530001' },
  'Arunachal Pradesh': { city: 'Itanagar', pincode: '791111' },
  Assam: { city: 'Guwahati', pincode: '781001' },
  Bihar: { city: 'Patna', pincode: '800001' },
  Chhattisgarh: { city: 'Raipur', pincode: '492001' },
  Goa: { city: 'Panaji', pincode: '403001' },
  Gujarat: { city: 'Ahmedabad', pincode: '380001' },
  Haryana: { city: 'Gurugram', pincode: '122001' },
  'Himachal Pradesh': { city: 'Shimla', pincode: '171001' },
  Jharkhand: { city: 'Ranchi', pincode: '834001' },
  Karnataka: { city: 'Bengaluru', pincode: '560001' },
  Kerala: { city: 'Thiruvananthapuram', pincode: '695001' },
  'Madhya Pradesh': { city: 'Bhopal', pincode: '462001' },
  Maharashtra: { city: 'Mumbai', pincode: '400001' },
  Manipur: { city: 'Imphal', pincode: '795001' },
  Meghalaya: { city: 'Shillong', pincode: '793001' },
  Mizoram: { city: 'Aizawl', pincode: '796001' },
  Nagaland: { city: 'Kohima', pincode: '797001' },
  Odisha: { city: 'Bhubaneswar', pincode: '751001' },
  Punjab: { city: 'Ludhiana', pincode: '141001' },
  Rajasthan: { city: 'Jaipur', pincode: '302001' },
  Sikkim: { city: 'Gangtok', pincode: '737101' },
  'Tamil Nadu': { city: 'Chennai', pincode: '600001' },
  Telangana: { city: 'Hyderabad', pincode: '500001' },
  Tripura: { city: 'Agartala', pincode: '799001' },
  'Uttar Pradesh': { city: 'Lucknow', pincode: '226001' },
  Uttarakhand: { city: 'Dehradun', pincode: '248001' },
  'West Bengal': { city: 'Kolkata', pincode: '700001' },
  'Andaman and Nicobar Islands': { city: 'Port Blair', pincode: '744101' },
  Chandigarh: { city: 'Chandigarh', pincode: '160001' },
  'Dadra and Nagar Haveli and Daman and Diu': { city: 'Silvassa', pincode: '396230' },
  Delhi: { city: 'New Delhi', pincode: '110001' },
  'Jammu and Kashmir': { city: 'Srinagar', pincode: '190001' },
  Ladakh: { city: 'Leh', pincode: '194101' },
  Lakshadweep: { city: 'Kavaratti', pincode: '682555' },
  Puducherry: { city: 'Puducherry', pincode: '605001' },
});

function clearPostalLookupCache() {
  postalLookupCache.clear();
  inFlightPostalRequests.clear();
}

function getPostalApiBaseUrl() {
  return String(process.env.POSTAL_PINCODE_API_URL || 'https://api.postalpincode.in').replace(/\/+$/, '');
}

function cacheSet(key, value) {
  if (postalLookupCache.size >= POSTAL_CACHE_MAX_ENTRIES) {
    postalLookupCache.clear();
  }
  postalLookupCache.set(key, value);
}

/**
 * Queries the Postal PIN Code API (`api.postalpincode.in`) with caching, in-flight
 * request deduplication (preventing TOCTOU cache races), and a 6s timeout.
 * Returns the PostOffice array on success, or [] on error/miss.
 */
async function fetchPostalOffices(endpointPath) {
  const cacheKey = endpointPath.toLowerCase();
  if (postalLookupCache.has(cacheKey)) {
    return postalLookupCache.get(cacheKey);
  }
  if (inFlightPostalRequests.has(cacheKey)) {
    return inFlightPostalRequests.get(cacheKey);
  }
  const isMockedFetch = typeof globalThis.fetch === 'function' && Boolean(globalThis.fetch._isMockFunction || globalThis.fetch.mock);
  if (typeof globalThis.fetch !== 'function' || (process.env.NODE_ENV === 'test' && !isMockedFetch)) {
    return [];
  }

  const requestPromise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), POSTAL_API_TIMEOUT_MS);
    try {
      const response = await globalThis.fetch(`${getPostalApiBaseUrl()}${endpointPath}`, {
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        return [];
      }
      const data = await response.json();
      const first = Array.isArray(data) ? data[0] : null;
      const offices = first && first.Status === 'Success' && Array.isArray(first.PostOffice)
        ? first.PostOffice
        : [];
      cacheSet(cacheKey, offices);
      return offices;
    } catch (err) {
      logger.warn('Postal PIN lookup failed; falling back to local resolution', { endpointPath, error: err && err.message }, 'PINCODE_SERVICE');
      return [];
    } finally {
      clearTimeout(timeout);
      inFlightPostalRequests.delete(cacheKey);
    }
  })();

  inFlightPostalRequests.set(cacheKey, requestPromise);
  return requestPromise;
}

function canonicalizeStateName(rawState) {
  const trimmed = cleanStr(rawState);
  if (!trimmed) return '';
  return extractIndianAddressLocation(trimmed).state || trimmed;
}

/**
 * Looks up Indian city and state for a 6-digit PIN code using the Postal PIN Code API.
 */
async function lookupPostalByPincode(pincode) {
  const pin = cleanPin(pincode);
  if (!/^[1-9]\d{5}$/.test(pin) || isDummyPincode(pin)) {
    return { pincode: pin, city: '', state: '' };
  }

  const offices = await fetchPostalOffices(`/pincode/${encodeURIComponent(pin)}`);
  if (!offices.length) {
    return { pincode: pin, city: '', state: '' };
  }

  const office = offices.find((candidate) => cleanStr(candidate.Pincode) === pin) || offices[0];
  const city = cleanStr(office.District || office.Name);
  const state = canonicalizeStateName(office.State);
  return { pincode: pin, city, state };
}

/**
 * Looks up PIN code and state for a city name via the Postal PIN Code API (`/postoffice/{city}`)
 * with local canonical city/state fallback when offline.
 */
async function lookupPostalByCity(city, expectedState = '') {
  const rawCity = cleanStr(city);
  if (!rawCity) {
    return { pincode: '', city: '', state: canonicalizeStateName(expectedState) };
  }

  const localParsed = extractIndianAddressLocation(rawCity);
  const searchCity = (localParsed.city || rawCity).replace(/\s*\([^)]+\)\s*$/, '').trim();
  const canonicalExpectedState = canonicalizeStateName(expectedState || localParsed.state);

  const offices = await fetchPostalOffices(`/postoffice/${encodeURIComponent(searchCity)}`);
  const validOffices = offices.filter((o) => /^[1-9]\d{5}$/.test(cleanStr(o.Pincode)) && !isDummyPincode(o.Pincode));

  if (validOffices.length > 0) {
    const cityLower = searchCity.toLowerCase();
    const stateFiltered = canonicalExpectedState
      ? validOffices.filter((o) => canonicalizeStateName(o.State).toLowerCase() === canonicalExpectedState.toLowerCase())
      : validOffices;
    const pool = stateFiltered.length > 0 ? stateFiltered : validOffices;
    const exactMatch =
      pool.find((o) => cleanStr(o.District).toLowerCase() === cityLower) ||
      pool.find((o) => cleanStr(o.Name).toLowerCase() === cityLower) ||
      pool[0];

    return {
      pincode: cleanStr(exactMatch.Pincode),
      city: rawCity,
      state: canonicalizeStateName(exactMatch.State || canonicalExpectedState),
    };
  }

  return {
    pincode: localParsed.pincode,
    city: rawCity,
    state: canonicalExpectedState,
  };
}

/**
 * Resolves the primary city and first PIN code for an Indian state/UT, validating via the
 * Postal PIN Code API when available and falling back to `STATE_PRIMARY_LOCATION`.
 */
async function lookupPostalByState(state) {
  const canonicalState = canonicalizeStateName(state);
  if (!canonicalState) {
    return { pincode: '', city: '', state: '' };
  }

  const primary = STATE_PRIMARY_LOCATION[canonicalState];
  const fallbackCity = primary
    ? primary.city
    : cleanStr((INDIAN_STATES_AND_CITIES[canonicalState] || [])[0]).replace(/\s*\([^)]+\)\s*$/, '').trim();
  const fallbackPincode = primary ? primary.pincode : '';

  if (fallbackCity) {
    const apiResolved = await lookupPostalByCity(fallbackCity, canonicalState);
    if (apiResolved.pincode && (!apiResolved.state || apiResolved.state.toLowerCase() === canonicalState.toLowerCase())) {
      return {
        pincode: apiResolved.pincode,
        city: apiResolved.city || fallbackCity,
        state: canonicalState,
      };
    }
  }

  return {
    pincode: fallbackPincode,
    city: fallbackCity,
    state: canonicalState,
  };
}

/**
 * Resolves Email-to-RFQ delivery address using the 5-step priority order:
 *   1. Full location (pincode + city + state) -> keep normalized values
 *   2. Only pincode -> populate city & state via postal lookup
 *   3. Only city -> populate pincode & state via postal lookup
 *   4. Only state -> populate primary city & pincode for that state
 *   5. No location fields -> fall back to registered buyer DB address
 */
async function resolveEmailDeliveryLocation(rawFields = {}, buyerLocation = {}) {
  const rawCityInput = cleanStr(rawFields.city);
  const rawStateInput = cleanStr(rawFields.state);
  const rawPincodeInput = cleanPin(rawFields.pincode);
  const rawLocationInput = cleanStr(rawFields.location);

  const hasExplicitLocation = Boolean(rawCityInput || rawStateInput || rawPincodeInput || rawLocationInput);

  // Step 5: No location provided in email -> fall back to registered buyer DB address
  if (!hasExplicitLocation) {
    const city = cleanStr(buyerLocation.city);
    const state = cleanStr(buyerLocation.state);
    const pincode = cleanPin(buyerLocation.pincode);
    const location = cleanStr(buyerLocation.location) || [city, state, pincode].filter(Boolean).join(', ');
    return { city, state, pincode, location, hasExplicitLocation: false };
  }

  // Pre-extract any embedded city/state/pincode from combined location/city strings
  const parsedFromLocation = rawLocationInput ? extractIndianAddressLocation(rawLocationInput) : { city: '', state: '', pincode: '' };
  const parsedFromCity = rawCityInput && looksLikeCombinedAddress(rawCityInput)
    ? extractIndianAddressLocation(rawCityInput)
    : { city: '', state: '', pincode: '' };

  let city = cleanStr(parsedFromCity.city || (!looksLikeCombinedAddress(rawCityInput) ? rawCityInput : '') || parsedFromLocation.city);
  let state = canonicalizeStateName(rawStateInput || parsedFromCity.state || parsedFromLocation.state);
  let pincode = cleanPin(rawPincodeInput || parsedFromCity.pincode || parsedFromLocation.pincode);

  if (pincode && (!city || !state)) {
    // Step 2: Pincode provided, city and/or state missing
    const byPin = await lookupPostalByPincode(pincode);
    if (!city) city = byPin.city;
    if (!state) state = byPin.state;
  } else if (city && (!pincode || !state)) {
    // Step 3: City provided, pincode and/or state missing
    const byCity = await lookupPostalByCity(city, state);
    if (!pincode) pincode = byCity.pincode;
    if (!state) state = byCity.state;
  } else if (state && !pincode && !city) {
    // Step 4: Only state provided, pincode and city missing
    const byState = await lookupPostalByState(state);
    city = byState.city;
    pincode = byState.pincode;
    state = byState.state;
  }

  // Step 1 & final formatting: never fall back to buyerLocation.location when hasExplicitLocation is true
  const joinedLocation = [city, state, pincode].filter(Boolean).join(', ');
  const location = rawLocationInput && looksLikeCombinedAddress(rawLocationInput)
    ? rawLocationInput
    : (joinedLocation || rawLocationInput);

  return {
    city,
    state,
    pincode,
    location,
    hasExplicitLocation: true,
  };
}

const cleanStr = (val) => String(val || '').trim();
const cleanPin = (val) => cleanStr(val).replace(/\s+/g, '');

/**
 * Checks if a string is a dummy, test, or sequential PIN code
 * @param {string} pincode
 * @returns {boolean}
 */
function isDummyPincode(pincode) {
  const clean = cleanPin(pincode);
  if (!clean) return false;

  if (DUMMY_PINCODE_SET.has(clean)) return true;

  // All identical digits (e.g. 000000, 111111, 777777)
  if (/^(\d)\1{5,}$/.test(clean)) return true;

  return false;
}

/**
 * Validates PIN / ZIP code using pure validation-based rules (no external network API).
 *
 * @param {string} pincode
 * @returns {Promise<{ valid: boolean, pincode: string, reason?: string, message?: string }>}
 */
async function validateAndLookupPincode(pincode) {
  const clean = String(pincode || '').trim();

  if (!clean) {
    return {
      valid: false,
      pincode: clean,
      reason: 'EMPTY_PINCODE',
      message: 'PIN code is required.',
    };
  }

  // Format check: 3 to 10 alphanumeric characters / hyphens / spaces
  if (!/^[A-Za-z0-9][A-Za-z0-9\s-]{2,9}$/.test(clean)) {
    return {
      valid: false,
      pincode: clean,
      reason: 'INVALID_FORMAT',
      message: 'PIN / ZIP Code must be 3 to 10 letters, digits, spaces or hyphens.',
    };
  }

  // Dummy PIN check
  if (isDummyPincode(clean)) {
    return {
      valid: false,
      pincode: clean,
      reason: 'DUMMY_PINCODE',
      message: 'Dummy or sequential PIN codes (e.g. 123456, 111111) are not allowed.',
    };
  }

  return {
    valid: true,
    pincode: clean,
    message: 'PIN code is valid.',
  };
}

module.exports = {
  isDummyPincode,
  validateAndLookupPincode,
  DUMMY_PINCODE_SET,
  STATE_PRIMARY_LOCATION,
  clearPostalLookupCache,
  lookupPostalByPincode,
  lookupPostalByCity,
  lookupPostalByState,
  resolveEmailDeliveryLocation,
};
