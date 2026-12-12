// @ts-check
import { createHmac, randomBytes } from "node:crypto";
import pino from "pino";
import { config } from "./config.js";

// Structured logging: one JSON object per line, nothing else. The logger takes only the fields listed
// in ALLOWED_FIELDS and only plain values, so what a caller or a character said, and a phone number,
// cannot get into a log line by accident. Errors are reported with `errorSummary`, never with their message.

/** Every field a log line may carry. Anything else is dropped. */
const ALLOWED_FIELDS = new Set([
  "callId", // last six characters of the call SID
  "caller", // keyed hash of the number, see callerKey
  "phase",
  "outcome",
  "latencyMs",
  "inputTokens",
  "outputTokens",
  "durationSeconds",
  "turns",
  "p50Ms",
  "p95Ms",
  "latencySamples",
  "where", // which part of the server an error came from
  "error", // errorSummary, never a message
  "reason",
  "code",
  "messageType",
  "tool", // name of a registered tool
  "tip", // id of a whisper tip (a key of WHISPER_TIPS), never its words
  "round", // number of the customer round
  // the rewind (src/call/session.js): numbers, a flag and the name of a verdict, never a word
  "offered",
  "moodBefore",
  "firstChange",
  "secondChange",
  "verdict",
  // limits (src/limits.js)
  "limit",
  "action",
  "minutes",
  "callsToday",
  "minutesToday",
  "minutesTotal",
  "concurrent",
  "store", // which counter store the limits use: memory or database
  // signature check (src/security/twilio-signature.js): fixed labels only
  "route",
  "signatureMode",
  "variant",
  "suppressed", // mismatches left out of the log since the last line
  "failures", // failed keep-awake requests since the last line
  // service
  "port",
  "model",
]);

/** @typedef {"fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent"} LogLevel */

/**
 * @param {import("node:stream").Writable | { write(line: string): unknown }} [destination] Default: standard output.
 * @param {string} [level]
 */
function createLogger(destination, level = config.logLevel) {
  return pino(
    {
      // An unknown LOG_LEVEL would make pino throw before anything could be logged.
      level: level in pino.levels.values || level === "silent" ? level : "info",
      base: null, // no pid and hostname
      formatters: { level: (label) => ({ level: label }) },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination ?? pino.destination({ fd: 1, sync: true }),
  );
}

let logger = createLogger();

/**
 * Sends the log lines somewhere else, for tests: every line is one JSON text ending in a newline.
 * Called without arguments it goes back to standard output.
 *
 * @param {{ write(line: string): unknown }} [destination]
 * @param {string} [level]
 */
export function setLogDestination(destination, level) {
  logger = createLogger(destination, level);
}

/**
 * Describes an error for the logs without its message or stack. Those can quote
 * the request, and with it what the caller or the agent said.
 *
 * @param {unknown} error
 */
export function errorSummary(error) {
  if (!(error instanceof Error)) return "non-error value thrown";
  const { status, code, provider } = /** @type {{ status?: unknown, code?: unknown, provider?: unknown }} */ (error);
  return [
    error.name,
    typeof status === "number" ? `status ${status}` : "",
    typeof code === "string" ? `code ${code}` : "",
    typeof provider === "string" ? `provider ${provider}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The last six characters of a call SID: enough to tell calls apart in the logs.
 *
 * @param {unknown} callSid
 */
export function shortSid(callSid) {
  return typeof callSid === "string" ? callSid.slice(-6) : "unknown";
}

/** Used when CALLER_HASH_SECRET is not set. Random per start, so keys do not survive a restart. @type {string | null} */
let randomSecret = null;

/**
 * Identifies a caller in logs and counters without the number: HMAC-SHA256 of the number, hex,
 * cut to twelve characters. A missing number gives the fixed key "anonymous", so those callers share one counter.
 *
 * @param {unknown} number
 * @param {string} [secret] Defaults to CALLER_HASH_SECRET.
 */
export function callerKey(number, secret = config.callerHashSecret) {
  if (typeof number !== "string" || number.trim() === "") return "anonymous";
  if (!secret) {
    if (!randomSecret) {
      randomSecret = randomBytes(32).toString("hex");
      logEvent(
        "config_warning",
        { reason: "CALLER_HASH_SECRET is not set: caller keys use a random secret and change on every restart" },
        "warn",
      );
    }
    secret = randomSecret;
  }
  return createHmac("sha256", secret).update(number.trim()).digest("hex").slice(0, 12);
}

/**
 * Writes one JSON line: `{"level","time","event", ...fields}`. `null` means "no data". Fields may hold only short call ids, caller keys,
 * phases, limit names and numbers: never a phone number and never anything that was said.
 *
 * @param {string} event
 * @param {Partial<Record<string, string | number | boolean | null | undefined>>} [fields]
 * @param {"info" | "warn" | "error" | "debug"} [level]
 */
export function logEvent(event, fields = {}, level = "info") {
  /** @type {Record<string, string | number | boolean | null>} */
  const line = {};
  for (const [name, value] of Object.entries(fields)) {
    const plain = value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
    if (ALLOWED_FIELDS.has(name) && plain) line[name] = value;
  }
  logger[level]({ event, ...line });
}

/**
 * Logs an `error` event. Only the error's type and codes are written, never its message or stack.
 *
 * @param {string} where Which part of the server failed, for example `model_request`.
 * @param {unknown} error
 * @param {Parameters<typeof logEvent>[1]} [fields]
 */
export function logError(where, error, fields = {}) {
  logEvent("error", { ...fields, where, error: errorSummary(error) }, "error");
}
