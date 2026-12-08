// @ts-check
import { createHmac, timingSafeEqual } from "node:crypto";
import { logEvent } from "../log.js";

/**
 * Check of Twilio's `X-Twilio-Signature` header, for the `/twiml` webhook and the WebSocket handshake.
 * https://www.twilio.com/docs/usage/webhooks/webhooks-security
 *
 * Nothing in here logs or returns the token, the header value or form field values.
 */

/** @typedef {"enforce" | "report" | "off"} SignatureMode */
/** @typedef {Record<string, string | string[]>} FormFields */

/**
 * @typedef {object} SignatureSettings
 * @property {SignatureMode} mode
 * @property {string} authToken Empty only when `mode` is "off".
 * @property {string} publicHost Public hostname without scheme; empty: use the host the proxy passed on.
 * @property {string} [warning] Something worth one line at startup.
 */

const MODES = /** @type {const} */ (["enforce", "report", "off"]);

/**
 * Validates the configuration. Throws with a message that names the variable and what to do.
 * Never includes the token in a message.
 *
 * @param {{ mode?: string, authToken?: string, publicHost?: string }} input
 * @returns {SignatureSettings}
 */
export function resolveSignatureSettings({
  mode = "",
  authToken = "",
  publicHost = "",
}) {
  const requested = mode.trim().toLowerCase();
  if (
    requested !== "" &&
    !MODES.includes(/** @type {SignatureMode} */ (requested))
  ) {
    throw new Error(
      `TWILIO_SIGNATURE_MODE must be one of ${MODES.join(", ")} (got an unknown value)`,
    );
  }
  if ((requested === "enforce" || requested === "report") && !authToken) {
    throw new Error(
      `TWILIO_SIGNATURE_MODE=${requested} needs TWILIO_AUTH_TOKEN, which is not set`,
    );
  }
  if (requested === "") {
    return authToken
      ? { mode: "report", authToken, publicHost }
      : {
          mode: "off",
          authToken: "",
          publicHost,
          warning:
            "Twilio signatures are not checked: TWILIO_AUTH_TOKEN is not set, so anyone can use this service",
        };
  }
  return {
    mode: /** @type {SignatureMode} */ (requested),
    authToken: requested === "off" ? "" : authToken,
    publicHost,
  };
}

/**
 * The value of the header: HMAC-SHA1 over the URL followed by the form fields sorted by name,
 * each name directly followed by its value, Base64-encoded, keyed with the auth token.
 * A name that occurs several times contributes its values sorted, as Twilio's Node helper library does.
 *
 * @param {string} authToken
 * @param {string} url
 * @param {FormFields} [fields]
 */
export function computeSignature(authToken, url, fields = {}) {
  let data = url;
  for (const name of Object.keys(fields).sort()) {
    const value = fields[name];
    data += Array.isArray(value)
      ? [...value]
          .sort()
          .map((each) => name + each)
          .join("")
      : name + value;
  }
  return createHmac("sha1", authToken).update(data).digest("base64");
}

/**
 * Constant-time comparison that is safe for strings of different length.
 *
 * @param {string} a
 * @param {string} b
 */
export function safeEqual(a, b) {
  // Hashing first makes both buffers the same length, which timingSafeEqual requires.
  const left = createHmac("sha256", "compare").update(a).digest();
  const right = createHmac("sha256", "compare").update(b).digest();
  return timingSafeEqual(left, right);
}

/**
 * @typedef {object} Candidate
 * @property {string} label Short name of the URL form, safe to log.
 * @property {string} url
 */

/**
 * Whether the header matches the signature of one of the candidate URLs. Never throws.
 *
 * @param {unknown} authToken
 * @param {unknown} header Value of `X-Twilio-Signature`; anything but a non-empty string fails.
 * @param {Candidate[]} candidates
 * @param {unknown} [fields]
 * @returns {{ valid: true, label: string } | { valid: false, label: null }}
 */
export function verifySignature(authToken, header, candidates, fields = {}) {
  try {
    if (typeof authToken !== "string" || authToken === "")
      return { valid: false, label: null };
    if (typeof header !== "string" || header === "")
      return { valid: false, label: null };
    const safeFields = normalizeFields(fields);
    /** @type {string | null} */
    let matched = null;
    // Go through every candidate, so the time does not tell which one was closest.
    for (const { label, url } of candidates) {
      if (
        safeEqual(header, computeSignature(authToken, url, safeFields)) &&
        matched === null
      )
        matched = label;
    }
    return matched === null
      ? { valid: false, label: null }
      : { valid: true, label: matched };
  } catch {
    return { valid: false, label: null };
  }
}

/**
 * Keeps string and string-array fields; anything else (no body, JSON, a parsed object) counts as no fields.
 *
 * @param {unknown} fields
 * @returns {FormFields}
 */
function normalizeFields(fields) {
  /** @type {FormFields} */
  const result = {};
  if (fields === null || typeof fields !== "object" || Array.isArray(fields))
    return result;
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === "string") result[name] = value;
    else if (
      Array.isArray(value) &&
      value.every((each) => typeof each === "string")
    )
      result[name] = value;
  }
  return result;
}

/**
 * Hostname variants Twilio may have signed: with or without the default port 443.
 *
 * @param {string} host
 * @returns {{ plain: string, withPort: string | null }}
 */
function hostVariants(host) {
  if (host.endsWith(":443"))
    return { plain: host.slice(0, -4), withPort: host };
  // Another explicit port is part of the URL as it is. A bracketed IPv6 address has colons but no port.
  if (/:\d+$/.test(host)) return { plain: host, withPort: null };
  return { plain: host, withPort: `${host}:443` };
}

/**
 * Candidate URLs for the webhook: `https://` always, since a TLS-terminating proxy hides it from this server.
 *
 * @param {string} host
 * @param {string} pathAndQuery Path and query string exactly as requested.
 * @returns {Candidate[]}
 */
export function webhookCandidates(host, pathAndQuery) {
  const { plain, withPort } = hostVariants(host);
  /** @type {Candidate[]} */
  const list = [{ label: "https", url: `https://${plain}${pathAndQuery}` }];
  if (withPort)
    list.push({
      label: "https-with-port",
      url: `https://${withPort}${pathAndQuery}`,
    });
  return list;
}

/**
 * Candidate URLs for the WebSocket handshake. Which one Twilio signs is not documented, so all plausible forms.
 *
 * @param {string} host
 * @param {string} pathAndQuery
 * @returns {Candidate[]}
 */
export function handshakeCandidates(host, pathAndQuery) {
  const { plain, withPort } = hostVariants(host);
  /** @type {Candidate[]} */
  const list = [{ label: "wss", url: `wss://${plain}${pathAndQuery}` }];
  if (withPort)
    list.push({
      label: "wss-with-port",
      url: `wss://${withPort}${pathAndQuery}`,
    });
  list.push({ label: "https", url: `https://${plain}${pathAndQuery}` });
  if (withPort)
    list.push({
      label: "https-with-port",
      url: `https://${withPort}${pathAndQuery}`,
    });
  return list;
}

/**
 * The host the request was addressed to: the configured public host, else the first forwarded host, else `Host`.
 *
 * @param {string} publicHost
 * @param {import("node:http").IncomingHttpHeaders} headers
 */
export function publicHostOf(publicHost, headers) {
  if (publicHost) return publicHost;
  const forwarded = headers["x-forwarded-host"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
    ?.split(",")[0]
    ?.trim();
  return first || headers.host || "";
}

/**
 * Checks one request according to the mode and logs one line without any request content.
 *
 * @param {object} args
 * @param {SignatureSettings} args.settings
 * @param {"/twiml" | "/ws"} args.route
 * @param {import("node:http").IncomingHttpHeaders} args.headers
 * @param {string} args.pathAndQuery
 * @param {unknown} [args.fields]
 * @returns {boolean} Whether the request may go on.
 */
export function checkRequest({
  settings,
  route,
  headers,
  pathAndQuery,
  fields,
}) {
  if (settings.mode === "off") return true;
  const host = publicHostOf(settings.publicHost, headers);
  const candidates =
    route === "/ws"
      ? handshakeCandidates(host, pathAndQuery)
      : webhookCandidates(host, pathAndQuery);
  const result = verifySignature(
    settings.authToken,
    headers["x-twilio-signature"],
    candidates,
    fields,
  );
  logEvent(
    "signature_check",
    { route, signatureMode: settings.mode, outcome: result.valid ? "valid" : "mismatch", variant: result.label ?? "none" },
    result.valid ? "info" : "warn",
  );
  return result.valid || settings.mode === "report";
}
