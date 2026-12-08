// @ts-check

/**
 * The fields ConversationRelay accepts in each message a server may send, with
 * a check for each. Twilio rejects a message with an unknown field or an
 * invalid value (error 64107) and does not act on it, so a typo here means
 * silence on the phone.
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
    const valid = rules.fields[name];
    if (!valid) return `${type}: unexpected field "${name}"`;
    if (!valid(value)) return `${type}: invalid value for "${name}"`;
  }
  if (type === "language" && fields.ttsLanguage === undefined && fields.transcriptionLanguage === undefined) {
    return `language: needs "ttsLanguage" or "transcriptionLanguage"`;
  }
  if (type === "config" && fields.language === undefined && fields.session === undefined) {
    return `config: needs "language" or "session"`;
  }
  return null;
}
