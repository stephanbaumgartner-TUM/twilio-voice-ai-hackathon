// @ts-check

// The scenario file format and its validation. A scenario file is JSON written by a support team; it
// is read once at startup. Every error names the file and the field and says why, and never repeats the
// value: the text of a file is free text, and free text stays out of logs and error lines.

/** The temperaments a file may choose: the customer characters the code has (src/characters/customer-*.js). */
export const TEMPERAMENTS = /** @type {const} */ (["dana", "walter", "june"]);

/**
 * One case the customer calls about.
 *
 * @typedef {object} Scenario
 * @property {string} id File name without `.json`, or the id of a built-in scenario.
 * @property {"built-in" | "file"} source Where it comes from. A file's texts go into the prompt as quoted data.
 * @property {string} company The invented company the caller works for.
 * @property {string} [product] What the customer bought or uses. Files only.
 * @property {typeof TEMPERAMENTS[number]} temperament Which customer character plays the case.
 * @property {number} startMood 1 (nearly calm) to 9 (about to walk out). The customer's mood when the call is put through.
 * @property {string} openingLine What the customer says the moment she is put through. Spoken, so it follows the speech rules.
 * @property {string[]} customerKnows What happened: facts the customer knows and may mention.
 * @property {string[]} customerWants What the customer wants out of the call, most important first.
 * @property {string[]} agentMayOffer What the support agent is allowed to offer.
 * @property {string} [acceptable] What the customer accepts as a solution. Built-in scenarios only.
 */

/** Spoken when a file gives no `openingLine`. Says nothing about the case, so it fits every case. */
export const DEFAULT_OPENING_LINE = "Finally, a human! I have a problem, and I need it sorted out today.";

/** Limits of the format. A longer text is an error, not cut short. */
export const LIMITS = /** @type {const} */ ({
  company: 60,
  product: 80,
  /** Each entry of a list. */
  item: 300,
  /** Number of entries: [min, max]. */
  whatHappened: [1, 8],
  customerWants: [1, 5],
  supportMayOffer: [1, 8],
  openingLine: 200,
  openingWords: 35,
  fileBytes: 16 * 1024,
  files: 50,
});

/** File names, and so scenario names: lower case, digits and dashes. */
export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

const FIELDS = ["company", "product", "whatHappened", "customerWants", "supportMayOffer", "temperament", "startMood", "openingLine"];
/** Control characters, invisible formatting characters (zero-width, bidirectional) and line or paragraph separators. */
// Control, format and line-separator characters, plus invisible fillers and variation selectors that can hide text.
const FORBIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/u;

/**
 * Checks a parsed scenario file and turns it into a `Scenario`. Throws an `Error` that names the file and the field.
 *
 * @param {unknown} raw The parsed JSON.
 * @param {string} name The scenario name: the file name without `.json`.
 * @returns {Scenario}
 */
export function validateScenario(raw, name) {
  const where = `${name}.json`;
  /** @param {string} field @param {string} reason @returns {never} */
  const fail = (field, reason) => {
    throw new Error(`Scenario file ${where}: field "${field}" ${reason}`);
  };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Scenario file ${where}: the file must hold one JSON object`);
  }
  const object = /** @type {Record<string, unknown>} */ (raw);
  for (const key of Object.keys(object)) {
    if (!FIELDS.includes(key)) throw new Error(`Scenario file ${where}: field "${safeKey(key)}" is not part of the format (known fields: ${FIELDS.join(", ")})`);
  }

  /** @param {string} field @param {number} max @param {boolean} [required] */
  const text = (field, max, required = true) => {
    const value = object[field];
    if (value === undefined) return required ? fail(field, "is missing") : undefined;
    return checkText(field, value, max, fail);
  };
  /** @param {string} field @param {readonly [number, number]} range */
  const list = (field, range) => {
    const value = object[field];
    if (value === undefined) return fail(field, "is missing");
    if (!Array.isArray(value)) return fail(field, "must be a list of texts");
    if (value.length < range[0] || value.length > range[1]) return fail(field, `must have ${range[0]} to ${range[1]} entries`);
    return value.map((entry, index) => checkText(`${field}[${index}]`, entry, LIMITS.item, fail));
  };

  const company = /** @type {string} */ (text("company", LIMITS.company));
  const product = /** @type {string} */ (text("product", LIMITS.product));
  const whatHappened = list("whatHappened", LIMITS.whatHappened);
  const customerWants = list("customerWants", LIMITS.customerWants);
  const supportMayOffer = list("supportMayOffer", LIMITS.supportMayOffer);

  const temperament = object.temperament;
  if (temperament === undefined) fail("temperament", `is missing (choose one of: ${TEMPERAMENTS.join(", ")})`);
  if (typeof temperament !== "string" || !TEMPERAMENTS.includes(/** @type {never} */ (temperament))) {
    fail("temperament", `must be one of: ${TEMPERAMENTS.join(", ")}`);
  }

  const startMood = object.startMood;
  if (startMood === undefined) fail("startMood", "is missing");
  if (typeof startMood !== "number" || !Number.isInteger(startMood) || startMood < 1 || startMood > 9) {
    fail("startMood", "must be a whole number from 1 (nearly calm) to 9 (about to walk out); 0 and 10 would end the shift at once");
  }

  const openingLine = text("openingLine", LIMITS.openingLine, false) ?? DEFAULT_OPENING_LINE;
  if (/\d/.test(openingLine)) fail("openingLine", "must not contain digits: it is read aloud, so write numbers out as words");
  if (/[*_#`<>[\]{}|\\]|^\s*-\s/.test(openingLine)) fail("openingLine", "must be plain spoken text without markdown or special symbols");
  if (openingLine.split(/\s+/).filter(Boolean).length > LIMITS.openingWords) fail("openingLine", `must have at most ${LIMITS.openingWords} words`);

  return {
    id: name,
    source: "file",
    company,
    product,
    temperament: /** @type {Scenario["temperament"]} */ (temperament),
    startMood: /** @type {number} */ (startMood),
    openingLine,
    customerKnows: whatHappened,
    customerWants,
    agentMayOffer: supportMayOffer,
  };
}

/**
 * A one-line plain text of at most `max` characters.
 *
 * @param {string} field
 * @param {unknown} value
 * @param {number} max
 * @param {(field: string, reason: string) => never} fail
 * @returns {string}
 */
function checkText(field, value, max, fail) {
  if (typeof value !== "string") return fail(field, "must be a text");
  // NFKC folds look-alikes such as fullwidth < > into plain ones, which the data block then escapes.
  const trimmed = value.normalize("NFKC").trim();
  if (trimmed === "") return fail(field, "must not be empty");
  if (FORBIDDEN_CHARACTERS.test(trimmed)) return fail(field, "must be one line of plain text without control or invisible characters");
  if (trimmed.length > max) return fail(field, `must have at most ${max} characters`);
  return trimmed;
}

/** A key from the file, shortened and stripped so that an odd key cannot fill or bend the message. @param {string} key */
const safeKey = (key) => key.replace(/[^\w.-]/g, "?").slice(0, 40);
