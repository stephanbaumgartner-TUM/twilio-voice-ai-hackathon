// @ts-check
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import { buildApp } from "../src/app.js";
import { TOKEN_TTL_SECONDS, browserCallEnabled, registerBrowserCallRoutes } from "../src/browser-call/routes.js";
import { createVoiceToken } from "../src/browser-call/token.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

// LEG-31: the browser call. Off without its settings; tokens are limited per address and day and in total.

const SETTINGS = {
  accountSid: "AC00000000000000000000000000000000",
  apiKey: "SK00000000000000000000000000000000",
  apiSecret: "test-secret-not-real",
  appSid: "AP00000000000000000000000000000000",
};

/** @param {string} token */
function decode(token) {
  const [header, payload, signature] = token.split(".");
  const expected = createHmac("sha256", SETTINGS.apiSecret).update(`${header}.${payload}`).digest("base64url");
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString()),
    payload: JSON.parse(Buffer.from(payload, "base64url").toString()),
    signed: signature === expected,
  };
}

/** @param {Partial<Parameters<typeof registerBrowserCallRoutes>[1]>} [options] */
function appWith(options = {}) {
  const app = Fastify();
  registerBrowserCallRoutes(app, { settings: SETTINGS, ...options });
  return app;
}

/** @param {import("fastify").FastifyInstance} app @param {string} address */
const askToken = (app, address) => app.inject({ method: "POST", url: "/call/token", headers: { "x-forwarded-for": address } });

test("without its settings the browser call does not exist: /call and the token endpoint answer 404", async () => {
  const app = buildApp({ client: fakeClaude([]).client });
  for (const [method, url] of [
    ["GET", "/call"],
    ["GET", "/call/app.js"],
    ["GET", "/call/twilio.min.js"],
    ["POST", "/call/token"],
  ]) {
    const response = await app.inject({ method: /** @type {"GET" | "POST"} */ (method), url });
    assert.equal(response.statusCode, 404, `${method} ${url}`);
  }
  await app.close();
});

test("one missing setting is enough to keep it off", () => {
  assert.equal(browserCallEnabled(SETTINGS), true);
  for (const name of /** @type {const} */ (["accountSid", "apiKey", "apiSecret", "appSid"])) {
    assert.equal(browserCallEnabled({ ...SETTINGS, [name]: "" }), false, name);
  }
});

test("with its settings the page, its script and the SDK are served, with a strict content security policy", async () => {
  const app = appWith();
  const page = await app.inject({ method: "GET", url: "/call" });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-type"] ?? "", /text\/html/);
  assert.match(page.body, /<button id="call"/);
  assert.match(String(page.headers["content-security-policy"]), /script-src 'self';/);
  assert.equal(page.headers["set-cookie"], undefined);
  const script = await app.inject({ method: "GET", url: "/call/app.js" });
  assert.equal(script.statusCode, 200);
  assert.match(script.body, /\/call\/token/);
  const sdk = await app.inject({ method: "GET", url: "/call/twilio.min.js" });
  assert.equal(sdk.statusCode, 200);
  assert.ok(sdk.body.length > 100_000, "the SDK bundle is served");
  await app.close();
});

test("a token is a signed Twilio Access Token that only allows calls to the TwiML App, for at most ten minutes", async () => {
  const app = appWith({ addressKey: (address) => `key-of-${address === "203.0.113.7" ? "a" : "b"}` });
  const response = await askToken(app, "203.0.113.7");
  assert.equal(response.statusCode, 200);
  const { token, ttlSeconds } = response.json();
  assert.equal(ttlSeconds, TOKEN_TTL_SECONDS);
  const { header, payload, signed } = decode(token);
  assert.ok(signed, "signed with the API key secret");
  assert.deepEqual(header, { alg: "HS256", typ: "JWT", cty: "twilio-fpa;v=1" });
  assert.equal(payload.iss, SETTINGS.apiKey);
  assert.equal(payload.sub, SETTINGS.accountSid);
  assert.ok(payload.exp - payload.iat <= 600);
  assert.deepEqual(payload.grants, { identity: "web_key-of-a", voice: { outgoing: { application_sid: SETTINGS.appSid } } });
  assert.ok(!token.includes("203.0.113.7") && !JSON.stringify(payload).includes("203.0.113.7"), "no address in the token");
  await app.close();
});

test("createVoiceToken sets the times from the given clock", () => {
  const token = createVoiceToken({ ...SETTINGS, identity: "web_x", ttlSeconds: 600, nowMs: 1_700_000_000_000 });
  const { payload, signed } = decode(token);
  assert.ok(signed);
  assert.equal(payload.iat, 1_700_000_000);
  assert.equal(payload.exp, 1_700_000_600);
  assert.equal(payload.jti, `${SETTINGS.apiKey}-1700000000`);
});

test("the token endpoint refuses an address after its daily limit, and the next day it gives tokens again", async (t) => {
  const lines = captureLogs(t);
  let time = 0;
  const app = appWith({ perAddress: 2, perDay: 100, now: () => time });
  assert.equal((await askToken(app, "198.51.100.1")).statusCode, 200);
  assert.equal((await askToken(app, "198.51.100.1")).statusCode, 200);
  const refused = await askToken(app, "198.51.100.1");
  assert.equal(refused.statusCode, 429);
  assert.ok(refused.json().error);
  assert.equal((await askToken(app, "198.51.100.2")).statusCode, 200, "another address is not affected");
  time += 24 * 60 * 60_000;
  assert.equal((await askToken(app, "198.51.100.1")).statusCode, 200);
  const logs = parseLogs(lines);
  assert.deepEqual(
    logs.map((line) => line.event).filter((event) => event.startsWith("browser_token")),
    ["browser_token_issued", "browser_token_issued", "browser_token_refused", "browser_token_issued", "browser_token_issued"],
  );
  assert.ok(!lines.some((line) => line.includes("198.51.100")), "addresses appear only as keyed hashes");
  await app.close();
});

test("the token endpoint refuses everyone once the day's total is used up", async () => {
  const app = appWith({ perAddress: 5, perDay: 3 });
  for (const address of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) assert.equal((await askToken(app, address)).statusCode, 200);
  assert.equal((await askToken(app, "192.0.2.4")).statusCode, 429);
  await app.close();
});

test("an address over its own limit does not use up the day's total", async () => {
  const app = appWith({ perAddress: 1, perDay: 2 });
  assert.equal((await askToken(app, "192.0.2.10")).statusCode, 200);
  for (let i = 0; i < 5; i += 1) assert.equal((await askToken(app, "192.0.2.10")).statusCode, 429);
  assert.equal((await askToken(app, "192.0.2.11")).statusCode, 200);
  await app.close();
});
