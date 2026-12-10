// @ts-check
// The ElevenLabs voices of the characters: the defaults, the candidates the team compares by phone, the check of
// a `CR_VOICE_*` value and the audition script. No side effects: it reads no file and not `process.env`.
// Format: https://www.twilio.com/docs/voice/conversationrelay/voice-configuration

/**
 * One voice the team can compare. `id` is the ElevenLabs voice ID as Twilio lists it for ConversationRelay.
 * `code` is the language code the voice has in the audition: ConversationRelay picks the voice by the `lang` of a
 * reply, so each candidate needs a code of its own there.
 *
 * @typedef {object} Candidate
 * @property {string} id
 * @property {string} code
 */

/** Customer (Dana) candidates, in audition order. The first one is the default. @type {readonly Candidate[]} */
export const CUSTOMER_CANDIDATES = [
  { id: "UgBBYS2sOqTuMpoF3BR0", code: "en-US" },
  { id: "21m00Tcm4TlvDq8ikWAM", code: "en-CA" },
  { id: "NYC9WEgkq1u4jiqBseQ9", code: "en-IE" },
];

/** Supervisor (Ruth) candidates, in audition order. The first one is the default. @type {readonly Candidate[]} */
export const SUPERVISOR_CANDIDATES = [
  { id: "Fahco4VZzobUeiPqni1S", code: "en-GB" },
  { id: "XrExE9yKIg1WjnnlVkGX", code: "en-AU" },
  { id: "9Ft9sm9dzvprPILZmLJl", code: "en-IN" },
];

/**
 * Customer two (Walter, `CR_VOICE_CUSTOMER_TWO`) and customer three (June, `CR_VOICE_CUSTOMER_THREE`): example voices of
 * Twilio's voice configuration page, so that no two characters share a voice ID. Their language codes are `VOICE` in
 * their character files (`en-AU`, `en-IN`); both codes are in that page's table of ElevenLabs default voices. They are
 * not part of the audition, which compares the voices of Dana and Ruth.
 */
export const DEFAULT_CUSTOMER_TWO_VOICE = "NYC9WEgkq1u4jiqBseQ9";
export const DEFAULT_CUSTOMER_THREE_VOICE = "21m00Tcm4TlvDq8ikWAM";

/** Used when `CR_VOICE_CUSTOMER` is not set. */
export const DEFAULT_CUSTOMER_VOICE = /** @type {Candidate} */ (CUSTOMER_CANDIDATES[0]).id;
/** Used when `CR_VOICE_SUPERVISOR` is not set. */
export const DEFAULT_SUPERVISOR_VOICE = /** @type {Candidate} */ (SUPERVISOR_CANDIDATES[0]).id;

/** The sentence every candidate speaks in the audition. Plain speech, no numbers in digits. */
export const AUDITION_SENTENCE =
  "Thanks for calling Potted Post. I am sorry about the wait, and I will sort this out for you right away.";

const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/**
 * The lines of the audition, in order: each is spoken in the voice that belongs to its `lang`.
 *
 * @returns {{ lang: string, token: string }[]}
 */
export function auditionLines() {
  return [...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map(({ code }, index) => ({
    lang: code,
    token: `Voice ${NUMBER_WORDS[index] ?? String(index + 1)}. ${AUDITION_SENTENCE}`,
  }));
}

/** The `<Language>` elements of the audition: one code per candidate, each with its voice. */
export function auditionLanguages() {
  return [...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map(({ code, id }) => ({ code, voice: id }));
}

/**
 * Checks a `CR_VOICE_*` value against the documented format `voiceId-model-speed_stability_similarity`: the voice ID is
 * required, the model and the settings are optional. With settings, every value of the model must be given: speed,
 * stability and similarity for earlier models, stability and similarity for v3 and v4 (speed 1.0 may be given there
 * too, any other speed is rejected by Twilio). Speed is 0.7 to 1.2, stability and similarity 0.0 to 1.0, with one or two
 * decimal places. Throws an `Error` that names the variable and the reason and never quotes the value.
 *
 * @param {string} name Name of the environment variable, for the message.
 * @param {string | undefined} value Empty or missing: `fallback`.
 * @param {string} fallback
 * @returns {string} The value to use.
 */
export function parseVoice(name, value, fallback) {
  const text = value?.trim();
  if (!text) return fallback;
  const fail = (/** @type {string} */ reason) => {
    throw new Error(`${name} is not a valid ElevenLabs voice: ${reason}. Expected voiceId, voiceId-model or voiceId-model-speed_stability_similarity`);
  };
  const parts = text.split("-");
  const [id, ...rest] = parts;
  if (!id || !/^[A-Za-z0-9]{10,40}$/.test(id)) fail("the voice ID must be ten to forty letters and digits");
  /** @type {string | undefined} */
  let model;
  if (rest.length > 0 && /^[A-Za-z][A-Za-z0-9_]*$/.test(rest[0] ?? "")) model = rest.shift();
  if (rest.length > 1) fail("there is more than one settings part");
  const settings = rest[0];
  if (rest.length === 1 && !settings) fail("the settings part is empty");
  if (settings !== undefined) {
    const values = settings.split("_");
    const modern = model !== undefined && /^v[34](_|$)/.test(model);
    if (values.length > 3 || values.some((item) => !/^\d\.\d{1,2}$/.test(item))) {
      fail("settings are numbers with one or two decimal places, separated by underscores");
    }
    const numbers = values.map(Number);
    const allowed = modern ? [2, 3] : [3];
    if (!allowed.includes(numbers.length)) {
      fail(modern ? "v3 and v4 take stability_similarity" : "give speed_stability_similarity, all three values");
    }
    const [speed, stability, similarity] = numbers.length === 3 ? numbers : [1, ...numbers];
    if (/** @type {number} */ (speed) < 0.7 || /** @type {number} */ (speed) > 1.2) fail("speed must be from 0.7 to 1.2");
    if (modern && speed !== 1) fail("speed must be omitted or 1.0 for v3 and v4");
    if (/** @type {number} */ (stability) > 1) fail("stability must be from 0.0 to 1.0");
    if (/** @type {number} */ (similarity) > 1) fail("similarity must be from 0.0 to 1.0");
  }
  return text;
}

/**
 * `VOICE_AUDITION`: `1` switches the audition on, `0` or empty off. The value is not echoed.
 *
 * @param {string | undefined} value
 */
export function parseAudition(value) {
  const text = value?.trim();
  if (!text || text === "0") return false;
  if (text === "1") return true;
  throw new Error("VOICE_AUDITION must be 1 (audition on) or 0 (off)");
}

/**
 * Whether a configured voice string (`voiceId-model-...`) names an ElevenLabs model that reads audio tags such as
 * `[whispering]`. The Twilio voice-configuration page says only v3 and v4 (`v3`, `v3_conversational`, `v4`, `v4_turbo`)
 * support them; no suffix means an earlier model (Twilio's default is `flash_v2_5`), which would read the tag aloud.
 *
 * @param {string} voice
 */
export function voiceSupportsAudioTags(voice) {
  const model = voice.trim().split("-")[1] ?? "";
  return /^v[34](_|$)/.test(model);
}
