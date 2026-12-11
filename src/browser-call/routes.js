// @ts-check
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { callerKey as keyOf, logEvent } from "../log.js";
import { createRateLimiter } from "../shift/rate-limit.js";
import { createVoiceToken } from "./token.js";

// The browser call: `/call` is a page with a Call button that phones the characters through the Voice JavaScript SDK.
//
// Cost path: a token lets the browser place one kind of call, to our TwiML App, whose voice URL is `/twiml`. From there
// the call is admitted by `src/limits.js` like a phone call (duration, concurrency, per-caller and minute budgets), so
// a browser call can never cost more than a phone call. The tokens themselves are limited per client address and day
// and in total per day, so nobody can collect many of them. Client addresses are only counted as keyed hashes.
// No cookies, no tracking, no recording.

/** Tokens per client address and day. A shift takes one call; a few retries are fine. */
export const TOKENS_PER_ADDRESS_PER_DAY = 6;
/** Tokens per day over all clients. The minute budgets in src/limits.js stay the real cap on cost. */
export const TOKENS_PER_DAY = 60;
/** Twilio allows up to 24 hours; a call is at most four minutes, so ten minutes leave time to read the page. */
export const TOKEN_TTL_SECONDS = 600;
const DAY_MS = 24 * 60 * 60_000;

const PUBLIC_DIR = new URL("../../public/", import.meta.url);

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
  // The SDK talks to Twilio over HTTPS and WebSockets and plays its ring tones from Twilio's servers.
  // Media itself runs over WebRTC, which this header does not govern.
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' https://*.twilio.com wss://*.twilio.com; media-src https://*.twilio.com blob:; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "permissions-policy": "microphone=(self)",
};

/**
 * @typedef {object} BrowserCallSettings
 * @property {string} accountSid
 * @property {string} apiKey
 * @property {string} apiSecret
 * @property {string} appSid
 */

/** True when every setting the token needs is there. @param {BrowserCallSettings} settings */
export function browserCallEnabled(settings) {
  return Boolean(settings.accountSid && settings.apiKey && settings.apiSecret && settings.appSid);
}

/**
 * The client address for counting. Behind the host's proxy the socket address is the proxy's, so the last
 * `X-Forwarded-For` entry (the one the nearest proxy added) is used when there is one. Same rule as src/shift/routes.js.
 *
 * @param {import("fastify").FastifyRequest} request
 */
function clientAddress(request) {
  const forwarded = request.headers["x-forwarded-for"];
  const last = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").at(-1)?.trim();
  return last || request.ip;
}

/** The SDK's browser bundle, served by us so the page needs no third-party script host. */
function readSdk() {
  const entry = createRequire(import.meta.url).resolve("@twilio/voice-sdk");
  return readFileSync(join(dirname(entry), "..", "dist", "twilio.min.js"));
}

/**
 * Registers `/call`, `/call/app.js`, `/call/twilio.min.js` and `POST /call/token`. Does nothing when a setting is
 * missing: then all four answer 404 like any unknown path.
 *
 * @param {import("fastify").FastifyInstance} app
 * @param {object} options
 * @param {BrowserCallSettings} options.settings
 * @param {() => number} [options.now]
 * @param {number} [options.perAddress]
 * @param {number} [options.perDay]
 * @param {(address: string) => string} [options.addressKey] Keyed hash of the client address. Default: the caller hash.
 */
export function registerBrowserCallRoutes(
  app,
  { settings, now = Date.now, perAddress = TOKENS_PER_ADDRESS_PER_DAY, perDay = TOKENS_PER_DAY, addressKey = keyOf },
) {
  if (!browserCallEnabled(settings)) return;
  const page = readFileSync(new URL("call.html", PUBLIC_DIR));
  const script = readFileSync(new URL("call.js", PUBLIC_DIR));
  const sdk = readSdk();
  const byAddress = createRateLimiter({ max: perAddress, windowMs: DAY_MS, now });
  const total = createRateLimiter({ max: perDay, windowMs: DAY_MS, now });

  app.get("/call", async (_request, reply) => {
    reply.headers(SECURITY_HEADERS).type("text/html; charset=utf-8").send(page);
  });
  app.get("/call/app.js", async (_request, reply) => {
    reply.headers(SECURITY_HEADERS).type("text/javascript; charset=utf-8").send(script);
  });
  app.get("/call/twilio.min.js", async (_request, reply) => {
    reply.headers({ ...SECURITY_HEADERS, "cache-control": "public, max-age=86400" }).type("text/javascript; charset=utf-8").send(sdk);
  });

  app.post("/call/token", async (request, reply) => {
    const key = addressKey(clientAddress(request));
    // The address limit first: one client hammering the endpoint must not use up the day's total for everyone.
    if (!byAddress.hit(key) || !total.hit("all")) {
      logEvent("browser_token_refused", { caller: key });
      reply.code(429).headers({ ...SECURITY_HEADERS, "retry-after": "3600" }).send({ error: "Too many calls from here today. Try again tomorrow." });
      return;
    }
    // The identity is the keyed hash of the address: `/twiml` sees `client:web_<hash>`, so the per-caller limit and the
    // caller memory work for browser callers as they do for phone numbers, and no address reaches Twilio.
    const token = createVoiceToken({ ...settings, identity: `web_${key}`, ttlSeconds: TOKEN_TTL_SECONDS, nowMs: now() });
    logEvent("browser_token_issued", { caller: key });
    reply.headers(SECURITY_HEADERS).send({ token, ttlSeconds: TOKEN_TTL_SECONDS });
  });
}
