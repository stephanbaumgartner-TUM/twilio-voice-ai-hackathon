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
 * @property {SignatureMode} mode What happens on `/twiml`.
 * @property {SignatureMode} wsMode What happens on the `/ws` handshake. The same as `mode` unless set on its own.
 * @property {string} authToken Empty only when both modes are "off".
 * @property {string} publicHost Public hostname without scheme; empty: use the host the proxy passed on.
 * @property {number} mismatchLogIntervalMs At most one mismatch line per route in this time. 0: one per mismatch.
 * @property {boolean} refuseCalls `/twiml` answers every call with a rejection and admits none. Set on a public deployment
 *   without `TWILIO_AUTH_TOKEN` whose mode was not explicitly set to `off`: nobody could tell Twilio from anyone else.
 * @property {string} [warning] Something worth one line at startup.
 */

const MODES = /** @type {const} */ (["enforce", "report", "off"]);

/**
 * @param {string} name Name of the environment variable, for the message.
 * @param {string} value
 * @returns {SignatureMode | ""}
 */
function parseMode(name, value) {
  const requested = value.trim().toLowerCase();
  if (requested !== "" && !MODES.includes(/** @type {SignatureMode} */ (requested))) {
    throw new Error(`${name} must be one of ${MODES.join(", ")} (got an unknown value)`);
  }
  return /** @type {SignatureMode | ""} */ (requested);
}

/**
 * Validates the configuration. Throws with a message that names the variable and what to do.
 * Never includes the token or another value in a message.
 *
 * @param {{ mode?: string, wsMode?: string, authToken?: string, publicHost?: string, mismatchLogIntervalMs?: number }} input
 * @returns {SignatureSettings}
 */
export function resolveSignatureSettings({
  mode = "",
  wsMode = "",
  authToken = "",
  publicHost = "",
  mismatchLogIntervalMs = 60_000,
}) {
  // A token copied with a line break or made of spaces would refuse every request without a word of explanation.
  const token = authToken.trim();
  const requested = parseMode("TWILIO_SIGNATURE_MODE", mode);
  const requestedWs = parseMode("TWILIO_SIGNATURE_WS_MODE", wsMode);
  // Signed URLs are built from this value, so a scheme or a path in it would fail every request.
  if (/[\s/]/.test(publicHost)) {
    throw new Error("PUBLIC_HOST must be a hostname without scheme and path, for example voice.example.com");
  }
  for (const [name, value] of [
    ["TWILIO_SIGNATURE_MODE", requested],
    ["TWILIO_SIGNATURE_WS_MODE", requestedWs],
  ]) {
    if ((value === "enforce" || value === "report") && !token) {
      throw new Error(`${name}=${value} needs TWILIO_AUTH_TOKEN, which is not set`);
    }
  }
  const resolved = requested || (token ? "report" : "off");
  const resolvedWs = requestedWs || resolved;
  /** @type {SignatureSettings} */
  const settings = {
    mode: resolved,
    wsMode: resolvedWs,
    authToken: resolved === "off" && resolvedWs === "off" ? "" : token,
    publicHost,
    mismatchLogIntervalMs,
    refuseCalls: false,
  };
  if (publicHost !== "" && !token && requested === "") {
    // Fail safe: the server starts (so /health and keep-awake work), but no call is answered until a token is set
    // or `TWILIO_SIGNATURE_MODE=off` says that open calls are meant.
    settings.refuseCalls = true;
    settings.warning =
      "TWILIO_AUTH_TOKEN is not set on a public deployment: every call is rejected. Set TWILIO_AUTH_TOKEN, or TWILIO_SIGNATURE_MODE=off to accept unsigned calls on purpose";
  } else if (requested === "" && !token) {
    settings.warning = "Twilio signatures are not checked: TWILIO_AUTH_TOKEN is not set, so anyone can use this service";
  }
  return settings;
}

/**
 * The value of the header: HMAC-SHA1 over the URL followed by the form fields sorted by name,
 * each name directly followed by its value, Base64-encoded, keyed with the auth token.
 * A name that occurs several times contributes its distinct values sorted, as Twilio's Node helper library does.
 * Only form fields are covered: Twilio signs a JSON body differently (a `bodySHA256` query parameter), and
 * voice webhooks are form-encoded.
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
      ? [...new Set(value)]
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
 * Without a configured host this trusts the proxy in front of the server to set `X-Forwarded-Host` itself. A client
 * that could choose it could at most replay a signature Twilio made for another host of the same account.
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
 * Builds the check for one server. Each checked request is logged as one `signature_check` line without any
 * request content. Valid requests are always logged; mismatches at most once per route and interval, with the
 * number left out since the last line, so a flood of unsigned requests cannot bury the other log lines.
 *
 * @param {SignatureSettings} settings
 * @param {{ now?: () => number }} [options] Clock in milliseconds, for tests.
 */
export function createSignatureCheck(settings, { now = Date.now } = {}) {
  /** @type {Map<string, { loggedAt: number, suppressed: number }>} */
  const mismatches = new Map();

  /**
   * @param {object} args
   * @param {"/twiml" | "/ws"} args.route
   * @param {import("node:http").IncomingHttpHeaders} args.headers
   * @param {string} args.pathAndQuery Path and query string exactly as requested.
   * @param {unknown} [args.fields] The parsed form body.
   * @returns {boolean} Whether the request may go on.
   */
  return function checkRequest({ route, headers, pathAndQuery, fields }) {
    const mode = route === "/ws" ? settings.wsMode : settings.mode;
    if (mode === "off") return true;
    const host = publicHostOf(settings.publicHost, headers);
    const candidates = route === "/ws" ? handshakeCandidates(host, pathAndQuery) : webhookCandidates(host, pathAndQuery);
    const result = verifySignature(settings.authToken, headers["x-twilio-signature"], candidates, fields);
    if (result.valid) {
      logEvent("signature_check", { route, signatureMode: mode, outcome: "valid", variant: result.label });
      return true;
    }
    const last = mismatches.get(route);
    const time = now();
    if (last && time - last.loggedAt < settings.mismatchLogIntervalMs) {
      last.suppressed += 1;
    } else {
      mismatches.set(route, { loggedAt: time, suppressed: 0 });
      logEvent(
        "signature_check",
        { route, signatureMode: mode, outcome: "mismatch", variant: "none", ...(last?.suppressed ? { suppressed: last.suppressed } : {}) },
        "warn",
      );
    }
    return mode === "report";
  };
}
