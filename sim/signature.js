// @ts-check
import { createHmac } from "node:crypto";

/**
 * The value of Twilio's `X-Twilio-Signature` header: HMAC-SHA1 over the full
 * request URL followed by the form fields sorted by name, each name directly
 * followed by its value, Base64-encoded, keyed with the account auth token.
 * https://www.twilio.com/docs/usage/webhooks/webhooks-security
 *
 * @param {string} authToken
 * @param {string} url The full URL including any query string.
 * @param {Record<string, string>} [params] Form fields of the request. None for a WebSocket handshake.
 */
export function twilioSignature(authToken, url, params = {}) {
  // Unix-style, case-sensitive ordering by name, as the documentation says.
  const data = Object.keys(params)
    .sort()
    .reduce((text, key) => text + key + params[key], url);
  return createHmac("sha1", authToken).update(data).digest("base64");
}
