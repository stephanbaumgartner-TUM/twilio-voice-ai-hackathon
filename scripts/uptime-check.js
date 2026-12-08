// @ts-check
// Checks that a deployment is up: `node scripts/uptime-check.js <base-url>`. Exit code 0: healthy, 1: not.
// Used by .github/workflows/uptime.yml, and by hand ("Is it up?" in docs/runbook.md). No dependencies, no
// secrets, one GET request per attempt. A sleeping free instance can take a while to wake up, so the first
// failure is followed by a pause and one more attempt with its own timeout; two failures in a row fail the run.
//
// What it prints is bounded: one short line per attempt with an HTTP status or an error name, never a response body.
import { pathToFileURL } from "node:url";

export const DEFAULTS = {
  attempts: 2,
  /** Generous: a sleeping instance can need a minute to answer. */
  timeoutMs: 90_000,
  /** Between a failed attempt and the next one. */
  pauseMs: 60_000,
  /** The health answer is tiny; more than this is not our service. */
  maxBodyBytes: 4096,
};

/** Keeps a value short and printable, so nothing from a response can break a log line or a workflow command. @param {unknown} value */
const clean = (value) => String(value).replace(/[^A-Za-z0-9_ .:/-]/g, "?").slice(0, 60);

/**
 * @typedef {object} Options
 * @property {typeof fetch} [fetch]
 * @property {(ms: number) => Promise<void>} [sleep] Pause between attempts. Tests pass one that does not wait.
 * @property {number} [attempts]
 * @property {number} [timeoutMs] Per attempt, covering the connection, the headers and the body.
 * @property {number} [pauseMs]
 * @property {number} [maxBodyBytes]
 * @property {(line: string) => void} [log]
 */

/**
 * One request. Resolves to a short description of the failure, or null when the answer is `200` with `"status":"ok"`.
 * Also used by scripts/preflight-submission.js.
 *
 * @param {string} healthUrl
 * @param {Required<Pick<Options, "fetch" | "timeoutMs" | "maxBodyBytes">>} options
 * @returns {Promise<string | null>}
 */
export async function attempt(healthUrl, { fetch: doFetch, timeoutMs, maxBodyBytes }) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    // A redirect is not a healthy answer: do not follow it somewhere else.
    const response = await doFetch(healthUrl, { signal, redirect: "manual", headers: { accept: "application/json" } });
    const text = await readBounded(response, maxBodyBytes);
    if (response.status !== 200) return `HTTP ${clean(response.status)}`;
    /** @type {unknown} */
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return "HTTP 200 but the body is not JSON";
    }
    const status = body !== null && typeof body === "object" ? /** @type {{ status?: unknown }} */ (body).status : undefined;
    return status === "ok" ? null : 'HTTP 200 but the body is not {"status":"ok"}';
  } catch (error) {
    if (signal.aborted) return `no complete answer within ${Math.round(timeoutMs / 1000)} s`;
    // Node's fetch hides the reason (ECONNREFUSED, ENOTFOUND, ...) in `cause`. Only names and codes are printed.
    const cause = error instanceof Error ? /** @type {{ code?: unknown }} */ (error.cause ?? error) : null;
    const code = typeof cause?.code === "string" ? cause.code : error instanceof Error ? error.name : "error";
    return `request failed (${clean(code)})`;
  }
}

/**
 * Reads at most `maxBytes` of the body; a longer body is not ours and counts as read.
 *
 * @param {Response} response
 * @param {number} maxBytes
 */
async function readBounded(response, maxBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (size > maxBytes) {
        // Too long to be a health answer, and not JSON that would parse as one.
        return text.slice(0, maxBytes);
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return text;
}

/**
 * @param {string} baseUrl Scheme and host, without a path. A trailing slash is fine.
 * @param {Options} [options]
 * @returns {Promise<boolean>} Whether the service is up.
 */
export async function checkUptime(baseUrl, options = {}) {
  const {
    fetch: doFetch = globalThis.fetch,
    sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    attempts = DEFAULTS.attempts,
    timeoutMs = DEFAULTS.timeoutMs,
    pauseMs = DEFAULTS.pauseMs,
    maxBodyBytes = DEFAULTS.maxBodyBytes,
    log = console.log,
  } = options;

  /** @type {URL | null} */
  let url = null;
  try {
    url = new URL(baseUrl);
  } catch {
    // The parser's message can quote the value.
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || (url.pathname !== "/" && url.pathname !== "")) {
    log("uptime: the address must look like https://host, without a path");
    return false;
  }
  // `origin` leaves out credentials, so an address with a password in it is never printed.
  const healthUrl = `${url.origin}/health`;
  const shown = clean(url.origin);

  for (let number = 1; number <= attempts; number += 1) {
    const failure = await attempt(healthUrl, { fetch: doFetch, timeoutMs, maxBodyBytes });
    if (failure === null) {
      log(`uptime: ${shown}/health attempt ${number}/${attempts} OK`);
      return true;
    }
    log(`uptime: ${shown}/health attempt ${number}/${attempts} FAILED: ${failure}`);
    if (number < attempts) await sleep(pauseMs);
  }
  log(`uptime: DOWN, ${attempts} attempts in a row failed`);
  return false;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const baseUrl = process.argv[2];
  if (!baseUrl) {
    console.log("usage: node scripts/uptime-check.js <base-url>");
    process.exit(1);
  }
  process.exit((await checkUptime(baseUrl)) ? 0 : 1);
}
