// @ts-check

/**
 * The fields ConversationRelay accepts in each message a server may send, with
 * a check for each. Twilio rejects a message with an unknown field or an
 * invalid value and does not act on it, so a typo here means silence on the
 * phone. Not modelled: Twilio closes the socket after ten rejected messages in a row.
 * https://www.twilio.com/docs/voice/conversationrelay/websocket-messages#sending-messages-to-twilio
 */
const isString = (/** @type {unknown} */ value) => typeof value === "string";
const isBoolean = (/** @type {unknown} */ value) => typeof value === "boolean";
const isObject = (/** @type {unknown} */ value) => value !== null && typeof value === "object";

/** @type {Record<string, { required: string[], fields: Record<string, (value: unknown) => boolean> }>} */
const MESSAGES = {
  text: {
    required: ["token"],
    fields: { token: isString, last: isBoolean, lang: isString, interruptible: isBoolean, preemptible: isBoolean },
  },
  play: {
    required: ["source"],
    fields: {
      source: (value) => typeof value === "string" && URL.canParse(value),
      loop: Number.isInteger,
      interruptible: isBoolean,
      preemptible: isBoolean,
    },
  },
  sendDigits: {
    required: ["digits"],
    fields: { digits: (value) => typeof value === "string" && /^[0-9w#*]+$/.test(value) },
  },
  language: {
    required: [],
    fields: {
      ttsLanguage: isString,
      transcriptionLanguage: isString,
      hints: isString,
      ttsProvider: isString,
      voice: isString,
      transcriptionProvider: isString,
      speechModel: isString,
    },
  },
  config: { required: [], fields: { language: isObject, session: isObject } },
  hints: { required: ["hints"], fields: { hints: isString } },
  end: { required: [], fields: { handoffData: isString } },
};

/**
 * Says why ConversationRelay would reject a message from the server.
 *
 * @param {unknown} message A parsed WebSocket message.
 * @returns {string | null} The reason, or `null` for a message Twilio accepts.
 */
export function messageProblem(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return "not a JSON object";
  const fields = /** @type {Record<string, unknown>} */ (message);
  const { type } = fields;
  if (typeof type !== "string" || !Object.hasOwn(MESSAGES, type)) return `unknown type ${JSON.stringify(type)}`;
  const rules = /** @type {(typeof MESSAGES)[string]} */ (MESSAGES[type]);

  for (const name of rules.required) {
    if (fields[name] === undefined || fields[name] === null) return `${type}: "${name}" is required`;
  }
  for (const [name, value] of Object.entries(fields)) {
    if (name === "type") continue;
    // hasOwn: a field named like something every object inherits ("constructor") is unknown too.
    if (!Object.hasOwn(rules.fields, name)) return `${type}: unexpected field "${name}"`;
    const valid = /** @type {(value: unknown) => boolean} */ (rules.fields[name]);
    if (!valid(value)) return `${type}: invalid value for "${name}"`;
  }
  if (type === "language") {
    if (fields.ttsLanguage === undefined && fields.transcriptionLanguage === undefined) {
      return `language: needs "ttsLanguage" or "transcriptionLanguage"`;
    }
    for (const [setting, language] of Object.entries(LANGUAGE_SETTINGS)) {
      if (fields[setting] !== undefined && fields[language] === undefined) {
        return `language: "${setting}" requires "${language}"`;
      }
    }
  }
  if (type === "config" && !hasSettings(fields.language) && !hasSettings(fields.session)) {
    return `config: needs at least one setting in "language" or "session"`;
  }
  return null;
}

/** Which language of a `language` message each of its other settings belongs to. @type {Record<string, string>} */
const LANGUAGE_SETTINGS = {
  hints: "transcriptionLanguage",
  transcriptionProvider: "transcriptionLanguage",
  speechModel: "transcriptionLanguage",
  ttsProvider: "ttsLanguage",
  voice: "ttsLanguage",
};

/** @param {unknown} value An object, or an array of objects, of a `config` message. */
function hasSettings(value) {
  if (Array.isArray(value)) return value.some(hasSettings);
  return value !== null && typeof value === "object" && Object.keys(value).length > 0;
}

/**
 * The `description` of the `error` message Twilio answers a rejected message
 * with. Per the documentation the code is 64101 for an invalid `interruptible`
 * or `preemptible`, none for rejected `config`, `hints` and `language`
 * updates, and 64107 for everything else.
 *
 * @param {string} problem From `messageProblem`.
 * @param {unknown} type The `type` of the rejected message, if it had one.
 */
export function errorDescription(problem, type) {
  if (type === "config" || type === "hints" || type === "language") return `Invalid ${type} update: ${problem}`;
  const code = /"(interruptible|preemptible)"/.test(problem) ? 64101 : 64107;
  const kind = typeof type === "string" ? `, type: ${type}` : "";
  return `Invalid message received, code: ${code}${kind}, error: ${problem}`;
}
