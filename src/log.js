// @ts-check
import { createHmac, randomBytes } from "node:crypto";
import { config } from "./config.js";

/**
 * Describes an error for the logs without its message or stack. Those can quote
 * the request, and with it what the caller or the agent said.
 *
 * @param {unknown} error
 */
export function errorSummary(error) {
  if (!(error instanceof Error)) return "non-error value thrown";
  const { status, code } = /** @type {{ status?: unknown, code?: unknown }} */ (error);
  return [error.name, typeof status === "number" ? `status ${status}` : "", typeof code === "string" ? `code ${code}` : ""]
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
      console.warn("CALLER_HASH_SECRET is not set: caller keys use a random secret and change on every restart");
    }
    secret = randomSecret;
  }
  return createHmac("sha256", secret).update(number.trim()).digest("hex").slice(0, 12);
}

/**
 * Writes one JSON line. Fields may hold only short call ids, caller keys, limit names and numbers:
 * never a phone number and never anything that was said.
 *
 * @param {string} event
 * @param {Record<string, string | number | boolean>} [fields]
 */
export function logEvent(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}
