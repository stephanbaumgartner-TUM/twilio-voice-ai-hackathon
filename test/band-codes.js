// @ts-check
// For tests that care about which character spoke, not about the mood band: maps a band code back to the
// customer's own code, so "Dana spoke" reads the same in every band.
import { CUSTOMER_BAND_CODES } from "../src/voices.js";

/** @type {Map<string, string>} */
const owners = new Map();
for (const [code, { heated, calm }] of Object.entries(CUSTOMER_BAND_CODES)) {
  owners.set(heated, code);
  owners.set(calm, code);
}

/** @param {string | undefined} lang */
export const baseCode = (lang) => (lang === undefined ? lang : (owners.get(lang) ?? lang));
