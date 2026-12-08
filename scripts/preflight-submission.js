// @ts-check
// Run before the submission: `railway run npm run preflight` (docs/runbook.md, "Before the submission").
// One line per check, PASS, FAIL or SKIP; the exit code is 1 when any check FAILs.
//
// Run through the host's CLI, so the environment is the production one: `railway run <command>` injects the
// service's variables into the command (https://docs.railway.com/cli/run). The base URL is the first argument and
// defaults to PUBLIC_BASE_URL in .github/workflows/uptime.yml.
//
// What it sends: a GET of /health, an unsigned POST of /twiml (refused by an enforced signature check), and, when
// TWILIO_AUTH_TOKEN is set, one correctly signed POST of /twiml for a made-up call. That one is a real admission:
// it takes a slot for a minute and is charged like a call that never connected (see docs/runbook.md). It never
// calls a phone and never uses Twilio's API.
//
// What it prints: check names, names of variables, numbers of the limits, HTTP status codes. Never a value of a
// variable, the token, a signature or a response body.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/settings.js";
import { attempt as healthAttempt, DEFAULTS as UPTIME_DEFAULTS } from "./uptime-check.js";

/** @typedef {{ name: string, status: "PASS" | "FAIL" | "SKIP", detail: string }} Result */

/** Variables the production service needs, besides the model key (see `modelKeyName`). Names only. */
export const REQUIRED_VARIABLES = ["TWILIO_AUTH_TOKEN", "CALLER_HASH_SECRET", "PUBLIC_HOST"];

/** Variables whose values must never appear in the output, whatever an error message says. */
const SECRET_VARIABLES = ["TWILIO_AUTH_TOKEN", "LLM_API_KEY", "LLM_FALLBACK_API_KEY", "ANTHROPIC_API_KEY", "CALLER_HASH_SECRET"];

/**
 * Bounds for the limits: what the Twilio promotional credit can carry. Each is [lowest, highest] of a sane value.
 * The defaults in src/settings.js lie inside them.
 */
export const LIMIT_BOUNDS = {
  maxCallSeconds: { name: "MAX_CALL_SECONDS", min: 30, max: 600 },
  maxConcurrentCalls: { name: "MAX_CONCURRENT_CALLS", min: 1, max: 5 },
  maxCallsPerCallerPerDay: { name: "MAX_CALLS_PER_CALLER_PER_DAY", min: 1, max: 10 },
  maxCallMinutesPerDay: { name: "MAX_CALL_MINUTES_PER_DAY", min: 1, max: 60 },
  totalCallMinutesBudget: { name: "TOTAL_CALL_MINUTES_BUDGET", min: 1, max: 500 },
};

/** The address the workflows check: the one constant in .github/workflows/uptime.yml. */
export function productionBaseUrl() {
  const yaml = readFileSync(new URL("../.github/workflows/uptime.yml", import.meta.url), "utf8");
  return /^\s*PUBLIC_BASE_URL:\s*"([^"]*)"/m.exec(yaml)?.[1] ?? "";
}

/** @param {string} base @param {string} path */
const urlOf = (base, path) => `${new URL(base).origin}${path}`;

/**
 * @typedef {object} Context
 * @property {string} baseUrl
 * @property {Record<string, string | undefined>} env
 * @property {typeof fetch} fetch
 * @property {number} timeoutMs
 */

/** @param {string} name @param {Result["status"]} status @param {string} detail @returns {Result} */
const result = (name, status, detail) => ({ name, status, detail });

/** `/health` answers with `"status":"ok"`. @param {Context} context */
export async function checkHealth({ baseUrl, fetch: doFetch, timeoutMs }) {
  const failure = await healthAttempt(urlOf(baseUrl, "/health"), { fetch: doFetch, timeoutMs, maxBodyBytes: UPTIME_DEFAULTS.maxBodyBytes });
  return failure === null ? result("health", "PASS", "/health answers with status ok") : result("health", "FAIL", failure);
}

/**
 * A POST to `/twiml` as a form. The body is never read: only the status and the content type matter.
 *
 * @param {Context} context
 * @param {Record<string, string>} fields
 * @param {Record<string, string>} [headers]
 */
async function postTwiml({ baseUrl, fetch: doFetch, timeoutMs }, fields, headers = {}) {
  const response = await doFetch(urlOf(baseUrl, "/twiml"), {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
  const text = (await response.text()).slice(0, 20_000);
  return { status: response.status, text };
}

/** A made-up call id: it cannot belong to a real call. */
const fakeCallSid = () => `CA${randomBytes(16).toString("hex")}`;

/** An unsigned `/twiml` request is refused: that is what `TWILIO_SIGNATURE_MODE=enforce` looks like from outside. @param {Context} context */
export async function checkUnsignedRefused(context) {
  const name = "unsigned /twiml is refused";
  try {
    const { status } = await postTwiml(context, { CallSid: fakeCallSid(), From: "preflight-unsigned" });
    if (status === 403) return result(name, "PASS", "403, the signature check is enforced");
    if (status === 200) {
      return result(
        name,
        "FAIL",
        "200: the signature check is not enforced, anyone can start calls. Set TWILIO_SIGNATURE_MODE=enforce (README, Signature check). This request was counted like a real call",
      );
    }
    return result(name, "FAIL", `HTTP ${status}, expected 403`);
  } catch (error) {
    return result(name, "FAIL", `request failed (${errorName(error)})`);
  }
}

/**
 * A correctly signed `/twiml` request gets ConversationRelay TwiML that points at this host.
 *
 * @param {Context} context
 */
export async function checkSignedTwiml(context) {
  const name = "signed /twiml gives ConversationRelay";
  const token = (context.env.TWILIO_AUTH_TOKEN ?? "").trim();
  if (!token) return result(name, "SKIP", "TWILIO_AUTH_TOKEN is not in this environment; run through the host's CLI, for example `railway run npm run preflight`");
  try {
    const { computeSignature } = await import("../src/security/twilio-signature.js");
    const { host } = new URL(context.baseUrl);
    const fields = { CallSid: fakeCallSid(), From: "preflight-check" };
    // The server signs `https://` URLs always: a TLS-terminating proxy hides the scheme from it.
    const signature = computeSignature(token, `https://${host}/twiml`, fields);
    const { status, text } = await postTwiml(context, fields, { "x-twilio-signature": signature });
    if (status !== 200) return result(name, "FAIL", `HTTP ${status}, expected 200. If 403: PUBLIC_HOST or the token differ from what Twilio signs with (docs/runbook.md, 403 after a host change)`);
    const attributes = /<ConversationRelay\s[^>]*?\burl="([^"]*)"/.exec(text);
    if (!attributes) {
      return result(name, "FAIL", "200 but no <ConversationRelay>: a limit refused the call (see limit_hit in the logs), or the TwiML is not ours");
    }
    const url = new URL((attributes[1] ?? "").replaceAll("&amp;", "&"));
    if (url.protocol !== "wss:") return result(name, "FAIL", "the ConversationRelay url is not wss://");
    if (url.host !== host) return result(name, "FAIL", "the ConversationRelay url points at another host than the address: check PUBLIC_HOST");
    return result(name, "PASS", `ConversationRelay with wss://${url.host}/ws`);
  } catch (error) {
    return result(name, "FAIL", `request failed (${errorName(error)})`);
  }
}

/** The model key's name depends on the provider. @param {Record<string, string | undefined>} env */
const modelKeyName = (env) => ((env.LLM_PROVIDER || "openai-compatible") === "anthropic" ? "ANTHROPIC_API_KEY" : "LLM_API_KEY");

/** The variables production needs are set. Names only. @param {Context} context */
export function checkRequiredVariables({ env }) {
  const name = "required variables";
  const required = [modelKeyName(env), ...REQUIRED_VARIABLES];
  const missing = required.filter((variable) => !env[variable]?.trim());
  return missing.length === 0
    ? result(name, "PASS", `${required.length} of ${required.length} set (${required.join(", ")})`)
    : result(name, "FAIL", `not set: ${missing.join(", ")}`);
}

/** PUBLIC_HOST is the host of the address, else the signature check and the TwiML name another host. @param {Context} context */
export function checkPublicHost({ env, baseUrl }) {
  const name = "PUBLIC_HOST matches the address";
  const configured = env.PUBLIC_HOST?.trim();
  if (!configured) return result(name, "SKIP", "PUBLIC_HOST is not set (see required variables)");
  return configured === new URL(baseUrl).host
    ? result(name, "PASS", "same host")
    : result(name, "FAIL", "PUBLIC_HOST differs from the host of the address; Twilio signs the address it calls");
}

/** The limits are on and inside bounds a promotional credit can carry. @param {Context} context */
export function checkLimits({ env }) {
  const name = "limits";
  try {
    const { limits } = loadConfig(env);
    const outside = [];
    const numbers = [];
    for (const [key, { name: variable, min, max }] of Object.entries(LIMIT_BOUNDS)) {
      const value = /** @type {Record<string, number>} */ (limits)[key] ?? Number.NaN;
      numbers.push(`${variable}=${value}`);
      if (!(value >= min && value <= max)) outside.push(`${variable} (${value === 0 ? "0 means off" : value}, allowed ${min} to ${max})`);
    }
    return outside.length === 0
      ? result(name, "PASS", numbers.join(", "))
      : result(name, "FAIL", `outside the sane bounds: ${outside.join("; ")}. Now: ${numbers.join(", ")}`);
  } catch (error) {
    // The messages of loadConfig name the variable and never its value.
    return result(name, "FAIL", `the settings do not load: ${errorMessage(error)}`);
  }
}

/** `/twiml` is enforced; the mode of `/ws` is reported. @param {Context} context */
export async function checkSignatureMode({ env }) {
  const name = "signature mode";
  try {
    const { resolveSignatureSettings } = await import("../src/security/twilio-signature.js");
    const { mode, wsMode } = resolveSignatureSettings({
      mode: env.TWILIO_SIGNATURE_MODE ?? "",
      wsMode: env.TWILIO_SIGNATURE_WS_MODE ?? "",
      authToken: env.TWILIO_AUTH_TOKEN ?? "",
      publicHost: env.PUBLIC_HOST ?? "",
    });
    const detail = `/twiml ${mode}, /ws ${wsMode}`;
    return mode === "enforce" ? result(name, "PASS", detail) : result(name, "FAIL", `${detail}. /twiml must be enforce: set TWILIO_SIGNATURE_MODE=enforce`);
  } catch (error) {
    return result(name, "FAIL", `the signature settings do not load: ${errorMessage(error)}`);
  }
}

/** A short error code or class name, such as ECONNREFUSED. Anything that does not look like one is not printed. @param {unknown} error */
const errorName = (error) => {
  const cause = error instanceof Error ? /** @type {{ code?: unknown }} */ (error.cause ?? error) : null;
  const name = typeof cause?.code === "string" ? cause.code : error instanceof Error ? error.name : "error";
  return /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name) ? name : "error";
};

/**
 * Blanks every secret value of the environment in a text, whatever put it there.
 *
 * @param {string} text
 * @param {Record<string, string | undefined>} env
 */
export function redact(text, env) {
  let clean = text;
  for (const variable of SECRET_VARIABLES) {
    const value = env[variable]?.trim();
    if (value && value.length >= 6) clean = clean.replaceAll(value, "***");
  }
  return clean;
}

/** @param {unknown} error */
const errorMessage = (error) => (error instanceof Error ? error.message : "unknown error").slice(0, 200);

/**
 * Runs every check, one after the other, so the order of the lines is always the same.
 *
 * @param {string} baseUrl
 * @param {Record<string, string | undefined>} env
 * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<Result[]>}
 */
export async function runPreflight(baseUrl, env, { fetch: doFetch = globalThis.fetch, timeoutMs = UPTIME_DEFAULTS.timeoutMs } = {}) {
  /** @type {URL | null} */
  let url = null;
  try {
    url = new URL(baseUrl);
  } catch {
    // The parser's message can quote the value.
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    return [result("address", "FAIL", "pass the address as https://host, or set PUBLIC_BASE_URL in .github/workflows/uptime.yml")];
  }
  /** @type {Context} */
  const context = { baseUrl: url.origin, env, fetch: doFetch, timeoutMs };
  const results = [
    await checkHealth(context),
    await checkUnsignedRefused(context),
    await checkSignedTwiml(context),
    checkRequiredVariables(context),
    checkPublicHost(context),
    checkLimits(context),
    await checkSignatureMode(context),
  ];
  // No check is meant to carry a value. Should one get in through an error, it does not leave this function.
  return results.map((check) => ({ ...check, detail: redact(check.detail, env) }));
}

/**
 * One line of the output, blanked once more: the second of two guards, for a result that did not come from `runPreflight`.
 *
 * @param {Result} check
 * @param {Record<string, string | undefined>} env
 */
export function formatResult({ status, name, detail }, env) {
  return redact(`${status}  ${name}: ${detail}`, env);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const baseUrl = process.argv[2] || productionBaseUrl();
  const results = await runPreflight(baseUrl, process.env);
  for (const check of results) console.log(formatResult(check, process.env));
  const failed = results.filter((check) => check.status === "FAIL").length;
  console.log(failed === 0 ? "preflight: no check failed" : `preflight: ${failed} check${failed === 1 ? "" : "s"} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}
