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
 * Mood bands: the customer's voice follows the mood the server computes (src/call/mood.js), never the model. A band is
 * the same voice ID and model as the configured voice with other settings, declared as an extra `<Language>` element
 * with a code of its own; the session picks the code of the band the current mood falls in when a reply starts.
 * `neutral` is the configured voice as it is and keeps the character's own code.
 *
 * @typedef {"heated" | "neutral" | "calm"} MoodBand
 */

/**
 * The thresholds and settings of the bands. `heatedFrom`: mood at or above this is heated. `calmUntil`: mood at or below
 * this is calm. `heated` and `calm` are `speed_stability_similarity` (speed is left out for v3 and v4 voices).
 *
 * @typedef {object} VoiceBands
 * @property {boolean} enabled `CR_VOICE_BANDS`. Off: no band elements, every customer line uses the neutral code.
 * @property {number} heatedFrom
 * @property {number} calmUntil
 * @property {string} heated
 * @property {string} calm
 */

/** Heated: a little faster and less steady. Calm: slower and steadier. Similarity stays at Twilio's usual 0.75. @type {VoiceBands} */
export const DEFAULT_VOICE_BANDS = { enabled: false, heatedFrom: 7, calmUntil: 3, heated: "1.1_0.3_0.75", calm: "0.95_0.7_0.75" };

/**
 * The language code of each customer's neutral band to the codes of its heated and calm band. Twilio's documentation
 * does not say which codes `<Language code>` accepts beyond the examples and the table of default voices, nor whether
 * two elements may share a voice ID, so these are English regional codes, all different from each other and from
 * the neutral codes; the voice is always named in the element, so the code only selects it.
 *
 * @type {Readonly<Record<string, { heated: string, calm: string }>>}
 */
export const CUSTOMER_BAND_CODES = {
  "en-US": { heated: "en-NZ", calm: "en-ZA" },
  "en-AU": { heated: "en-SG", calm: "en-PH" },
  "en-IN": { heated: "en-HK", calm: "en-NG" },
};

/**
 * The band the server's mood falls in. Always `neutral` while the bands are off.
 *
 * @param {number} mood
 * @param {Pick<VoiceBands, "enabled" | "heatedFrom" | "calmUntil">} [bands]
 * @returns {MoodBand}
 */
export function moodBand(mood, { enabled, heatedFrom, calmUntil } = DEFAULT_VOICE_BANDS) {
  if (!enabled) return "neutral";
  if (mood >= heatedFrom) return "heated";
  if (mood <= calmUntil) return "calm";
  return "neutral";
}

/**
 * The language code a customer speaks with in a band. A code that has no entry in `CUSTOMER_BAND_CODES` keeps its own.
 *
 * @param {string} code The customer's own (neutral) code.
 * @param {MoodBand} band
 */
export function bandCode(code, band) {
  if (band === "neutral") return code;
  return CUSTOMER_BAND_CODES[code]?.[band] ?? code;
}

/**
 * The configured voice with the settings of a band: same voice ID, same model. For v3 and v4 the speed is left out,
 * because those models take only stability and similarity.
 *
 * @param {string} voice A valid `CR_VOICE_*` value.
 * @param {string} settings `speed_stability_similarity`.
 */
export function bandVoice(voice, settings) {
  const [id, model] = voice.trim().split("-");
  const modern = /^v[34](_|$)/.test(model ?? "");
  const values = modern ? settings.split("_").slice(1).join("_") : settings;
  const bandSettings = model && /^[A-Za-z]/.test(model) ? `${id}-${model}-${values}` : `${id}-${values}`;
  return parseVoice("a voice band", bandSettings, "");
}

/**
 * The switch `CR_VOICE_BANDS`: `on` or `off`, default `off`. It stays off until a phone test confirms that Twilio accepts
 * the band codes (Linear LEG-78): a rejected code means the utterance is not spoken.
 *
 * @param {string | undefined} value
 */
export function parseVoiceBandsSwitch(value) {
  const text = value?.trim();
  if (!text || text === "off") return false;
  if (text === "on") return true;
  throw new Error("CR_VOICE_BANDS must be on or off");
}

/**
 * Checks the settings of a band (`CR_VOICE_HEATED`, `CR_VOICE_CALM`): `speed_stability_similarity`, same ranges as a voice.
 *
 * @param {string} name
 * @param {string | undefined} value
 * @param {string} fallback
 */
export function parseBandSettings(name, value, fallback) {
  const text = value?.trim();
  if (!text) return fallback;
  if (!/^\d\.\d{1,2}_\d\.\d{1,2}_\d\.\d{1,2}$/.test(text)) {
    throw new Error(`${name} must be speed_stability_similarity, for example 1.1_0.3_0.75`);
  }
  try {
    parseVoice(name, `UgBBYS2sOqTuMpoF3BR0-${text}`, "");
  } catch {
    throw new Error(`${name} is out of range: speed 0.7 to 1.2, stability and similarity 0.0 to 1.0`);
  }
  return text;
}

/**
 * The two mood thresholds (`CR_VOICE_HEATED_FROM_MOOD`, `CR_VOICE_CALM_UNTIL_MOOD`): whole moods from 0 to 10, calm below heated.
 *
 * @param {string | undefined} heatedFrom
 * @param {string | undefined} calmUntil
 * @returns {Pick<VoiceBands, "heatedFrom" | "calmUntil">}
 */
export function parseBandThresholds(heatedFrom, calmUntil) {
  /** @param {string} name @param {string | undefined} value @param {number} fallback */
  const read = (name, value, fallback) => {
    const text = value?.trim();
    if (!text) return fallback;
    const number = Number(text);
    if (!Number.isInteger(number) || number < 0 || number > 10) throw new Error(`${name} must be a whole mood from 0 to 10`);
    return number;
  };
  const result = {
    heatedFrom: read("CR_VOICE_HEATED_FROM_MOOD", heatedFrom, DEFAULT_VOICE_BANDS.heatedFrom),
    calmUntil: read("CR_VOICE_CALM_UNTIL_MOOD", calmUntil, DEFAULT_VOICE_BANDS.calmUntil),
  };
  if (result.calmUntil >= result.heatedFrom) throw new Error("CR_VOICE_CALM_UNTIL_MOOD must be lower than CR_VOICE_HEATED_FROM_MOOD");
  return result;
}

/** Which customer bands the audition plays, after the candidates: Dana's heated and calm band. The neutral band is the configured `CR_VOICE_CUSTOMER` (Voice one with the default). */
const AUDITION_BANDS = /** @type {const} */ (["heated", "calm"]);
const AUDITION_CUSTOMER_CODE = "en-US";

/**
 * The lines of the audition, in order: each is spoken in the voice that belongs to its `lang`. The six candidates come
 * first, then, with the bands on, Dana's voice in each of its other mood bands ("Voice seven, Dana heated."). With the
 * bands off there are only the six candidates.
 *
 * @param {Pick<VoiceBands, "enabled">} [bands]
 * @returns {{ lang: string, token: string }[]}
 */
export function auditionLines(bands = DEFAULT_VOICE_BANDS) {
  const candidates = [...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map(({ code }, index) => ({
    lang: code,
    token: `Voice ${NUMBER_WORDS[index] ?? String(index + 1)}. ${AUDITION_SENTENCE}`,
  }));
  if (!bands.enabled) return candidates;
  const extra = AUDITION_BANDS.map((band, offset) => {
    const index = candidates.length + offset;
    return {
      lang: bandCode(AUDITION_CUSTOMER_CODE, band),
      token: `Voice ${NUMBER_WORDS[index] ?? String(index + 1)}, Dana ${band}. ${AUDITION_SENTENCE}`,
    };
  });
  return [...candidates, ...extra];
}

/**
 * The `<Language>` elements of the audition: one code per candidate, each with its voice, then Dana's mood bands, made
 * from the configured customer voice.
 *
 * @param {string} [customerVoice] `CR_VOICE_CUSTOMER`. Default: the first candidate.
 * @param {VoiceBands} [bands] With `enabled` off, the band elements are left out.
 */
export function auditionLanguages(customerVoice = DEFAULT_CUSTOMER_VOICE, bands = DEFAULT_VOICE_BANDS) {
  const candidates = [...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map(({ code, id }) => ({ code, voice: id }));
  if (!bands.enabled) return candidates;
  return [
    ...candidates,
    ...AUDITION_BANDS.map((band) => ({ code: bandCode(AUDITION_CUSTOMER_CODE, band), voice: bandVoice(customerVoice, bands[band]) })),
  ];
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
