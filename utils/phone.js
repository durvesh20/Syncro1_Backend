// utils/phone.js
// Phone numbers are stored in E.164 ("+919876543210"): a leading "+", the
// country dial code, then the national subscriber number, digits only.
//
// Rows created before international support existed hold a bare 10-digit
// Indian number ("9876543210"). Nothing rewrites those on read, so every
// lookup by phone goes through phoneLookupVariants() to match either shape.

const { COUNTRIES, DIAL_CODES_BY_LENGTH, DEFAULT_DIAL_CODE } = require('./countryDialCodes');

const E164_MIN_DIGITS = 7;   // shortest usable international number
const E164_MAX_DIGITS = 15;  // ITU-T E.164 hard limit

const digitsOnly = (value) => String(value == null ? '' : value).replace(/\D/g, '');

/**
 * Turn user input into E.164, or null when it cannot be read as a phone number.
 * Accepts "+91 98765-43210", "0091 9876543210", "09876543210" and "9876543210".
 * A value with no country code is read as `defaultDialCode`.
 */
const normalizePhone = (value, defaultDialCode = DEFAULT_DIAL_CODE) => {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;

  let digits;
  if (raw.startsWith('+')) {
    digits = digitsOnly(raw);
  } else {
    const allDigits = digitsOnly(raw);
    if (!allDigits) return null;
    if (allDigits.startsWith('00')) {
      digits = allDigits.slice(2);                  // 00 is the international prefix
    } else {
      // National format: drop the trunk prefix (the leading 0 in 011-23456789)
      // before attaching the country code.
      digits = digitsOnly(defaultDialCode) + allDigits.replace(/^0+/, '');
    }
  }

  if (digits.length < E164_MIN_DIGITS || digits.length > E164_MAX_DIGITS) return null;
  return `+${digits}`;
};

/**
 * Split E.164 into its dial code and national number using the longest known
 * matching code. Unknown codes fall back to the default so callers always get
 * something renderable.
 */
const splitPhone = (e164) => {
  const value = String(e164 == null ? '' : e164).trim();
  const digits = digitsOnly(value);
  if (!digits) return { dial: DEFAULT_DIAL_CODE, national: '' };

  // A bare 10-digit legacy row is an Indian national number.
  if (!value.startsWith('+') && digits.length === 10) {
    return { dial: DEFAULT_DIAL_CODE, national: digits };
  }

  const withPlus = `+${digits}`;
  const dial = DIAL_CODES_BY_LENGTH.find(d => withPlus.startsWith(d));
  if (!dial) return { dial: DEFAULT_DIAL_CODE, national: digits };
  return { dial, national: withPlus.slice(dial.length) };
};

const countryForDial = (dial) => COUNTRIES.find(c => c.dial === dial) || null;

/**
 * Length check for a mobile number, strict where we know the country's rule.
 * India also has to start 6-9, which is what every Indian mobile series uses.
 */
const isValidMobile = (e164) => {
  const normalized = normalizePhone(e164);
  if (!normalized) return false;
  const { dial, national } = splitPhone(normalized);
  if (!national) return false;

  if (dial === '+91') return /^[6-9]\d{9}$/.test(national);

  const country = countryForDial(dial);
  if (country && country.nationalDigits) return national.length === country.nationalDigits;
  return national.length >= 4 && national.length <= 14;
};

// ---------------------------------------------------------------------------
// Landlines
//
// A landline is stored as its national number only - "011-23456789" - because
// the part people know and dial is the STD code, not a country code. The STD
// code keeps its leading zero, which is how it is printed on letterheads.
// ---------------------------------------------------------------------------

const STD_MIN_DIGITS = 2;   // metro codes: 11 Delhi, 22 Mumbai, 80 Bengaluru
const STD_MAX_DIGITS = 5;
const SUBSCRIBER_MIN_DIGITS = 5;
const SUBSCRIBER_MAX_DIGITS = 8;

// Two-digit STD codes, needed only to split a legacy value typed with no
// separator ("01123456789"). Everything else falls back to a 3-digit code.
const TWO_DIGIT_STD_CODES = ['11', '20', '22', '33', '40', '44', '79', '80'];

// An Indian landline is 10 national digits: STD code plus subscriber number.
const INDIAN_NATIONAL_DIGITS = 10;

/**
 * Split a landline into its STD code and subscriber number.
 * Handles "011-23456789", "011 2345 6789" and the unseparated "01123456789".
 * Returns { std, number } with the STD code's leading zero stripped.
 */
const splitLandline = (value) => {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return { std: '', number: '' };

  // Anything that is not a digit separates the STD code from the number.
  const parts = raw.split(/[^0-9]+/).filter(Boolean);
  if (parts.length >= 2) {
    return {
      std: parts[0].replace(/^0+/, ''),
      number: parts.slice(1).join(''),
    };
  }

  const digits = digitsOnly(raw).replace(/^0+/, '');
  if (!digits) return { std: '', number: '' };

  // With no separator there is nothing marking where the STD code ends, so
  // only split when the value is long enough to hold both parts. A shorter
  // run of digits is a subscriber number typed without its STD code: return
  // it with no STD code so validation rejects it rather than inventing one.
  if (digits.length < INDIAN_NATIONAL_DIGITS) return { std: '', number: digits };

  const stdLength = TWO_DIGIT_STD_CODES.includes(digits.slice(0, 2)) ? 2 : 3;
  return { std: digits.slice(0, stdLength), number: digits.slice(stdLength) };
};

/** "11", "23456789" (in any accepted shape) -> "011-23456789", or null. */
const normalizeLandline = (value) => {
  const { std, number } = splitLandline(value);
  if (!std || !number) return null;
  if (std.length < STD_MIN_DIGITS || std.length > STD_MAX_DIGITS) return null;
  if (number.length < SUBSCRIBER_MIN_DIGITS || number.length > SUBSCRIBER_MAX_DIGITS) return null;
  return `0${std}-${number}`;
};

/** A landline needs both parts - a subscriber number alone is not dialable. */
const isValidLandline = (value) => normalizeLandline(value) !== null;

/**
 * Every stored shape that could be the same number, for uniqueness checks
 * against rows written before E.164. Only Indian numbers get the bare-national
 * variant, because that is the only legacy format in the database.
 */
const phoneLookupVariants = (value) => {
  const normalized = normalizePhone(value);
  if (!normalized) {
    const raw = String(value == null ? '' : value).trim();
    return raw ? [raw] : [];
  }
  const digits = digitsOnly(normalized);
  const { dial, national } = splitPhone(normalized);

  const variants = [normalized, digits, `00${digits}`];
  if (dial === DEFAULT_DIAL_CODE && national) {
    variants.push(national, `0${national}`);
  }
  return [...new Set(variants)];
};

/** "+919876543210" -> "+91 9876543210", for display only. */
const formatPhoneForDisplay = (value) => {
  const normalized = normalizePhone(value);
  if (!normalized) return String(value == null ? '' : value);
  const { dial, national } = splitPhone(normalized);
  return national ? `${dial} ${national}` : dial;
};

module.exports = {
  DEFAULT_DIAL_CODE,
  digitsOnly,
  normalizePhone,
  splitPhone,
  countryForDial,
  isValidMobile,
  splitLandline,
  normalizeLandline,
  isValidLandline,
  phoneLookupVariants,
  formatPhoneForDisplay,
};
