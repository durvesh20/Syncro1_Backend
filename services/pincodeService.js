// services/pincodeService.js
//
// Resolves an Indian PIN code to its city/district and state.
//
// There is no PIN code table in this repo, so this calls India Post's public
// lookup (api.postalpincode.in). Only the six-digit PIN code leaves the server
// - no company, user or request details are sent with it. Results are cached
// in memory because PIN codes effectively never change, which keeps the
// external service out of the hot path for repeat lookups.

const countryData = require('../utils/countries+states+cities.json');

const LOOKUP_URL = 'https://api.postalpincode.in/pincode';
const REQUEST_TIMEOUT_MS = 6000;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CACHE_MAX_ENTRIES = 5000;

// The state names the rest of the app uses (the dropdown is built from these),
// so a lookup result has to land on one of them exactly or the select shows blank.
const KNOWN_STATES = countryData.states.map(s => s.name);

const canonicalKey = (value) =>
  String(value || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');

const STATES_BY_KEY = new Map(KNOWN_STATES.map(name => [canonicalKey(name), name]));

// India Post spells a few of these differently from our list.
const STATE_ALIASES = {
  [canonicalKey('Pondicherry')]: 'Puducherry',
  [canonicalKey('Orissa')]: 'Odisha',
  [canonicalKey('Uttaranchal')]: 'Uttarakhand',
  [canonicalKey('NCT of Delhi')]: 'Delhi',
  [canonicalKey('New Delhi')]: 'Delhi',
  [canonicalKey('Dadra and Nagar Haveli')]: 'Dadra and Nagar Haveli and Daman and Diu',
  [canonicalKey('Daman and Diu')]: 'Dadra and Nagar Haveli and Daman and Diu',
};

/** India Post's state name -> the name used by the app's state dropdown. */
const canonicalState = (value) => {
  const key = canonicalKey(value);
  return STATES_BY_KEY.get(key) || STATE_ALIASES[key] || '';
};

const cache = new Map(); // pincode -> { value, expiresAt }

const readCache = (pincode) => {
  const hit = cache.get(pincode);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    cache.delete(pincode);
    return null;
  }
  return hit.value;
};

const writeCache = (pincode, value) => {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    // Oldest insertion first - enough for a cache this small.
    cache.delete(cache.keys().next().value);
  }
  cache.set(pincode, { value, expiresAt: Date.now() + CACHE_TTL_MS });
};

const isValidPincode = (value) => /^[1-9]\d{5}$/.test(String(value || '').trim());

/**
 * @returns {Promise<{pincode, city, district, state, localities}|null>}
 *   null when the PIN code is not on record.
 * @throws when the lookup service cannot be reached - callers should let the
 *   user type the address by hand rather than block them.
 */
const lookupPincode = async (rawPincode) => {
  const pincode = String(rawPincode || '').trim();
  if (!isValidPincode(pincode)) return null;

  const cached = readCache(pincode);
  if (cached !== null && cached !== undefined) return cached;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let payload;
  try {
    const response = await fetch(`${LOOKUP_URL}/${pincode}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'Syncro1-Backend' },
    });
    if (!response.ok) throw new Error(`Pincode lookup returned ${response.status}`);
    payload = await response.json();
  } finally {
    clearTimeout(timer);
  }

  const entry = Array.isArray(payload) ? payload[0] : null;
  const offices = entry && Array.isArray(entry.PostOffice) ? entry.PostOffice : [];

  if (!offices.length) {
    writeCache(pincode, null); // a wrong PIN code stays wrong; cache the miss
    return null;
  }

  const first = offices[0];
  const result = {
    pincode,
    // District is the closest thing India Post has to "city".
    city: first.District || first.Block || first.Name || '',
    district: first.District || '',
    state: canonicalState(first.State),
    // Post office names, so the form can offer a finer locality if it wants.
    localities: [...new Set(offices.map(o => o.Name).filter(Boolean))].slice(0, 25),
  };

  writeCache(pincode, result);
  return result;
};

module.exports = { lookupPincode, isValidPincode, canonicalState };
