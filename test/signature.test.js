// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { twilioSignature } from "../sim/signature.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { buildApp } from "../src/app.js";
import { config } from "../src/config.js";
import { createLimits } from "../src/limits.js";
import {
  computeSignature,
  createSignatureCheck,
  handshakeCandidates,
  resolveSignatureSettings,
  safeEqual,
  verifySignature,
  webhookCandidates,
} from "../src/security/twilio-signature.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

const TOKEN = "dummy-token-for-tests";
const HOST = "voice.example.com";

// Fixtures computed with getExpectedTwilioSignature of the official `twilio` Node package, version 6.4.0
// (also used in test/simulator.test.js). Twilio's documentation shows no example that includes an auth token.
const FIXTURE_FIELDS = {
  To: "+15555550101",
  Digits: "1234",
  From: "+15555550100",
  Caller: "+15555550100",
  CallSid: "CA1234567890ABCDE",
};
const FIXTURE_URL = "https://voice.example.com/twiml?source=test&attempt=2";
const FIXTURE_SIGNATURE = "DeQoM7L3l2KwAWvEK6HQTxHbrbw=";
const FIXTURE_WS_SIGNATURE = "LmFyXn27n8HDev4KdDwfsgkrc9Y=";

// ---- unit ----

test("computeSignature reproduces the fixtures of Twilio's helper library", () => {
  assert.equal(
    computeSignature("12345", FIXTURE_URL, FIXTURE_FIELDS),
    FIXTURE_SIGNATURE,
  );
  assert.equal(
    computeSignature("12345", "wss://voice.example.com/ws"),
    FIXTURE_WS_SIGNATURE,
  );
});

test("verifySignature accepts the fixture and says which candidate matched", () => {
  const candidates = webhookCandidates(HOST, "/twiml?source=test&attempt=2");
  assert.deepEqual(
    verifySignature("12345", FIXTURE_SIGNATURE, candidates, FIXTURE_FIELDS),
    { valid: true, label: "https" },
  );
  const ws = handshakeCandidates(HOST, "/ws");
  assert.deepEqual(verifySignature("12345", FIXTURE_WS_SIGNATURE, ws), {
    valid: true,
    label: "wss",
  });
});

test("the order of the form fields does not matter", () => {
  const reversed = Object.fromEntries(Object.entries(FIXTURE_FIELDS).reverse());
  const candidates = webhookCandidates(HOST, "/twiml?source=test&attempt=2");
  assert.equal(
    verifySignature("12345", FIXTURE_SIGNATURE, candidates, reversed).valid,
    true,
  );
});

test("a changed field, URL or token fails", () => {
  const candidates = webhookCandidates(HOST, "/twiml?source=test&attempt=2");
  assert.equal(
    verifySignature("12345", FIXTURE_SIGNATURE, candidates, {
      ...FIXTURE_FIELDS,
      Digits: "1235",
    }).valid,
    false,
  );
  assert.equal(
    verifySignature("12345", FIXTURE_SIGNATURE, candidates, {
      ...FIXTURE_FIELDS,
      Extra: "x",
    }).valid,
    false,
  );
  const fewer = { ...FIXTURE_FIELDS };
  delete (/** @type {Record<string, string>} */ (fewer).To);
  assert.equal(
    verifySignature("12345", FIXTURE_SIGNATURE, candidates, fewer).valid,
    false,
  );
  assert.equal(
    verifySignature(
      "12345",
      FIXTURE_SIGNATURE,
      webhookCandidates(HOST, "/twiml?source=test&attempt=3"),
      FIXTURE_FIELDS,
    ).valid,
    false,
  );
  assert.equal(
    verifySignature(
      "12345",
      FIXTURE_SIGNATURE,
      webhookCandidates("other.example.com", "/twiml?source=test&attempt=2"),
      FIXTURE_FIELDS,
    ).valid,
    false,
  );
  assert.equal(
    verifySignature("54321", FIXTURE_SIGNATURE, candidates, FIXTURE_FIELDS)
      .valid,
    false,
  );
  assert.equal(
    verifySignature("", FIXTURE_SIGNATURE, candidates, FIXTURE_FIELDS).valid,
    false,
  );
});

test("a missing or malformed header fails without throwing", () => {
  const candidates = webhookCandidates(HOST, "/twiml?source=test&attempt=2");
  for (const header of [
    undefined,
    null,
    "",
    42,
    {},
    ["a", "b"],
    "not base64 !!",
    "x".repeat(10_000),
    FIXTURE_SIGNATURE.slice(1),
  ]) {
    assert.equal(
      verifySignature("12345", header, candidates, FIXTURE_FIELDS).valid,
      false,
      String(header),
    );
  }
  for (const fields of [
    null,
    undefined,
    "text",
    7,
    [1, 2],
    { a: 1 },
    { a: { b: "c" } },
  ]) {
    assert.doesNotThrow(() =>
      verifySignature("12345", FIXTURE_SIGNATURE, candidates, fields),
    );
  }
  assert.equal(
    verifySignature(undefined, FIXTURE_SIGNATURE, candidates).valid,
    false,
  );
  assert.equal(verifySignature("12345", FIXTURE_SIGNATURE, []).valid, false);
});

test("the comparison is correct for strings of different length", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", "abc"), false);
  assert.equal(safeEqual("", ""), true);
});

test("candidate URLs: default port with and without, other ports as given", () => {
  assert.deepEqual(
    webhookCandidates("a.example.com", "/twiml?x=1").map((c) => [
      c.label,
      c.url,
    ]),
    [
      ["https", "https://a.example.com/twiml?x=1"],
      ["https-with-port", "https://a.example.com:443/twiml?x=1"],
    ],
  );
  assert.deepEqual(
    webhookCandidates("a.example.com:443", "/twiml").map((c) => c.url),
    ["https://a.example.com/twiml", "https://a.example.com:443/twiml"],
  );
  assert.deepEqual(
    handshakeCandidates("a.example.com", "/ws").map((c) => [c.label, c.url]),
    [
      ["wss", "wss://a.example.com/ws"],
      ["wss-with-port", "wss://a.example.com:443/ws"],
      ["https", "https://a.example.com/ws"],
      ["https-with-port", "https://a.example.com:443/ws"],
    ],
  );
  assert.deepEqual(
    webhookCandidates("a.example.com:8443", "/twiml").map((c) => c.url),
    ["https://a.example.com:8443/twiml"],
  );
});

test("a field name that repeats contributes its values sorted", () => {
  assert.equal(
    computeSignature("t", "https://h/twiml", { A: ["2", "1"], B: "x" }),
    computeSignature("t", "https://h/twiml", { B: "x", A: ["1", "2"] }),
  );
  assert.equal(
    verifySignature(
      "t",
      computeSignature("t", "https://h/p", { A: ["2", "1"] }),
      [{ label: "u", url: "https://h/p" }],
      { A: ["1", "2"] },
    ).valid,
    true,
  );
  // The same value twice counts once, as in Twilio's helper library.
  assert.equal(
    computeSignature("t", "https://h/twiml", { A: ["1", "1"] }),
    computeSignature("t", "https://h/twiml", { A: "1" }),
  );
});

// ---- configuration ----

test("the /ws mode follows the main mode unless it is set, and needs the token like it", () => {
  assert.equal(resolveSignatureSettings({ mode: "enforce", authToken: TOKEN }).wsMode, "enforce");
  assert.equal(resolveSignatureSettings({ authToken: TOKEN }).wsMode, "report");
  assert.equal(resolveSignatureSettings({}).wsMode, "off");
  const split = resolveSignatureSettings({ mode: "enforce", wsMode: "Report ", authToken: TOKEN });
  assert.deepEqual([split.mode, split.wsMode], ["enforce", "report"]);
  // Only /ws is checked: the token is still needed and kept.
  assert.equal(resolveSignatureSettings({ mode: "off", wsMode: "enforce", authToken: TOKEN }).authToken, TOKEN);
  assert.equal(resolveSignatureSettings({ mode: "off", authToken: TOKEN }).authToken, "");
  assert.throws(
    () => resolveSignatureSettings({ wsMode: "enforce" }),
    /TWILIO_SIGNATURE_WS_MODE=enforce needs TWILIO_AUTH_TOKEN/,
  );
  assert.throws(
    () => resolveSignatureSettings({ wsMode: "loose", authToken: TOKEN }),
    /TWILIO_SIGNATURE_WS_MODE must be one of/,
  );
});

test("a token of blanks counts as missing, and a token is used without the white space around it", () => {
  assert.equal(resolveSignatureSettings({ authToken: "  \n" }).mode, "off");
  assert.throws(() => resolveSignatureSettings({ mode: "enforce", authToken: " \t" }), /needs TWILIO_AUTH_TOKEN/);
  assert.equal(resolveSignatureSettings({ authToken: `${TOKEN}\n` }).authToken, TOKEN);
});

test("a PUBLIC_HOST with a scheme, a path or a blank stops the server at startup, without quoting it", () => {
  for (const publicHost of ["https://private-host.test", "private-host.test/", "private-host.test/twiml", "private host.test"]) {
    assert.throws(
      () => resolveSignatureSettings({ publicHost }),
      (/** @type {Error} */ error) => /PUBLIC_HOST must be a hostname/.test(error.message) && !error.message.includes("private"),
    );
  }
  for (const publicHost of ["", "voice.example.com", "voice.example.com:8443", "[::1]:3000"]) {
    assert.equal(resolveSignatureSettings({ publicHost }).publicHost, publicHost);
  }
});

test("mismatches are logged once per route and interval with the number left out, valid requests always", (t) => {
  const lines = captureLogs(t);
  let time = 1_000_000;
  const check = createSignatureCheck(
    resolveSignatureSettings({ mode: "enforce", authToken: TOKEN, publicHost: HOST }),
    { now: () => time },
  );
  const unsigned = () => check({ route: "/twiml", headers: {}, pathAndQuery: "/twiml" });
  const signed = () =>
    check({
      route: "/twiml",
      headers: { "x-twilio-signature": twilioSignature(TOKEN, `https://${HOST}/twiml`) },
      pathAndQuery: "/twiml",
    });
  for (let i = 0; i < 4; i++) assert.equal(unsigned(), false);
  assert.equal(signed(), true);
  // Another route has its own line.
  assert.equal(check({ route: "/ws", headers: {}, pathAndQuery: "/ws" }), false);
  time += 59_999;
  assert.equal(unsigned(), false);
  time += 1;
  assert.equal(unsigned(), false);
  assert.deepEqual(
    parseLogs(lines).map((line) => `${line.route} ${line.outcome} ${line.suppressed ?? "-"}`),
    ["/twiml mismatch -", "/twiml valid -", "/ws mismatch -", "/twiml mismatch 4"],
  );
});

test("mode defaults: report with a token, off with a warning without one", () => {
  assert.equal(resolveSignatureSettings({ authToken: TOKEN }).mode, "report");
  assert.equal(
    resolveSignatureSettings({ authToken: TOKEN }).warning,
    undefined,
  );
  const off = resolveSignatureSettings({});
  assert.equal(off.mode, "off");
  assert.match(off.warning ?? "", /not checked/);
  assert.equal(
    resolveSignatureSettings({ mode: "ENFORCE", authToken: TOKEN }).mode,
    "enforce",
  );
  assert.equal(
    resolveSignatureSettings({ mode: "off", authToken: TOKEN }).mode,
    "off",
  );
});

test("enforce or report without a token, and an unknown mode, stop the server at startup", () => {
  assert.throws(
    () => resolveSignatureSettings({ mode: "enforce" }),
    /enforce needs TWILIO_AUTH_TOKEN/,
  );
  assert.throws(
    () => resolveSignatureSettings({ mode: "report" }),
    /report needs TWILIO_AUTH_TOKEN/,
  );
  assert.throws(
    () => resolveSignatureSettings({ mode: "strict", authToken: TOKEN }),
    /TWILIO_SIGNATURE_MODE must be one of/,
  );
  // The message never contains the token.
  try {
    resolveSignatureSettings({ mode: "bogus", authToken: TOKEN });
  } catch (error) {
    assert.ok(!String(/** @type {Error} */ (error).message).includes(TOKEN));
  }
});

// ---- the app ----

/**
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof resolveSignatureSettings>[0]} signature
 * @param {ReturnType<typeof createLimits>} [limits]
 */
function startApp(t, signature, limits) {
  const lines = captureLogs(t);
  const { client, requests } = fakeClaude([{ deltas: ["Hello ", "caller."] }]);
  const app = buildApp({
    client,
    limits,
    // Every mismatch gets its line here; the test of the interval sets its own.
    signature: resolveSignatureSettings({ mismatchLogIntervalMs: 0, ...signature }),
  });
  t.after(() => app.close());
  /** One short text per checked request, in order: route, mode, outcome and matched variant. */
  const checks = () =>
    parseLogs(lines)
      .filter((line) => line.event === "signature_check")
      .map((line) => `${line.route} ${line.signatureMode} ${line.outcome} ${line.variant}`);
  return { app, requests, lines, checks };
}

const form = new URLSearchParams(FIXTURE_FIELDS).toString();
const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded" };

/**
 * @param {ReturnType<typeof startApp>["app"]} app
 * @param {{ url?: string, host?: string, signature?: string, headers?: Record<string, string> }} [options]
 */
function postTwiml(
  app,
  { url = "/twiml", host = HOST, signature, headers = {} } = {},
) {
  return app.inject({
    method: "POST",
    url,
    headers: {
      ...FORM_HEADERS,
      host,
      ...(signature ? { "x-twilio-signature": signature } : {}),
      ...headers,
    },
    body: form,
  });
}

test("/twiml in enforce: no signature and a wrong signature get 403 with an empty body", async (t) => {
  const { app } = startApp(t, { mode: "enforce", authToken: TOKEN });
  for (const signature of [
    undefined,
    "AAAA",
    twilioSignature("wrong-token", `https://${HOST}/twiml`, FIXTURE_FIELDS),
  ]) {
    const response = await postTwiml(app, { signature });
    assert.equal(response.statusCode, 403);
    assert.equal(response.body, "");
  }
});

test("/twiml in enforce: a signed or unsigned GET is answered 405, not admitted", async (t) => {
  const { app, checks } = startApp(t, { mode: "enforce", authToken: TOKEN });
  for (const headers of [
    { host: HOST },
    { host: HOST, "x-twilio-signature": twilioSignature(TOKEN, `https://${HOST}/twiml?CallSid=CA1`) },
  ]) {
    const response = await app.inject({ method: "GET", url: "/twiml?CallSid=CA1", headers });
    assert.equal(response.statusCode, 405);
    assert.equal(response.headers.allow, "POST");
  }
  assert.deepEqual(checks(), []);
});

test("/twiml in enforce: unsigned requests use up no limit", async (t) => {
  const limits = createLimits({ limits: { ...config.limits, maxConcurrentCalls: 1 } });
  const { app } = startApp(t, { mode: "enforce", authToken: TOKEN }, limits);
  for (let i = 0; i < 5; i++) assert.equal((await postTwiml(app)).statusCode, 403);
  // The one slot is still free for a real call ...
  const first = await postTwiml(app, { signature: twilioSignature(TOKEN, `https://${HOST}/twiml`, FIXTURE_FIELDS) });
  assert.match(first.body, /<ConversationRelay /);
  // ... and taken after it, so the limit does count in this setup.
  const other = { ...FIXTURE_FIELDS, CallSid: "CA22222222222222", From: "+15555550177" };
  const second = await app.inject({
    method: "POST",
    url: "/twiml",
    headers: { ...FORM_HEADERS, host: HOST, "x-twilio-signature": twilioSignature(TOKEN, `https://${HOST}/twiml`, other) },
    body: new URLSearchParams(other).toString(),
  });
  assert.equal(second.statusCode, 200);
  assert.doesNotMatch(second.body, /<ConversationRelay /);
});

test("/twiml in enforce while draining: unsigned gets 403, only a signed request learns about the restart", async (t) => {
  const { app } = startApp(t, { mode: "enforce", authToken: TOKEN });
  const drained = app.drain({ graceMs: 300 });
  assert.equal((await postTwiml(app)).statusCode, 403);
  const signed = await postTwiml(app, { signature: twilioSignature(TOKEN, `https://${HOST}/twiml`, FIXTURE_FIELDS) });
  assert.equal(signed.statusCode, 503);
  await drained;
});

test("/twiml in enforce: the right signature gets the TwiML", async (t) => {
  const { app } = startApp(t, { mode: "enforce", authToken: TOKEN });
  const response = await postTwiml(app, {
    signature: twilioSignature(TOKEN, `https://${HOST}/twiml`, FIXTURE_FIELDS),
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /<ConversationRelay /);
});

test("/twiml in enforce: a signature over a changed field is refused", async (t) => {
  const { app } = startApp(t, { mode: "enforce", authToken: TOKEN });
  const signature = twilioSignature(TOKEN, `https://${HOST}/twiml`, {
    ...FIXTURE_FIELDS,
    Digits: "9999",
  });
  assert.equal((await postTwiml(app, { signature })).statusCode, 403);
});

test("/twiml in enforce: the signed URL is https, whatever the server sees, with and without :443", async (t) => {
  const { app, checks } = startApp(t, { mode: "enforce", authToken: TOKEN });
  // The server is reached over plain http by the proxy; the URL Twilio signed is https.
  const plain = await postTwiml(app, {
    signature: twilioSignature(TOKEN, `https://${HOST}/twiml`, FIXTURE_FIELDS),
  });
  assert.equal(plain.statusCode, 200);
  const withPort = await postTwiml(app, {
    signature: twilioSignature(
      TOKEN,
      `https://${HOST}:443/twiml`,
      FIXTURE_FIELDS,
    ),
  });
  assert.equal(withPort.statusCode, 200);
  const http = await postTwiml(app, {
    signature: twilioSignature(TOKEN, `http://${HOST}/twiml`, FIXTURE_FIELDS),
  });
  assert.equal(http.statusCode, 403);
  assert.deepEqual(checks(), [
    "/twiml enforce valid https",
    "/twiml enforce valid https-with-port",
    "/twiml enforce mismatch none",
  ]);
});

test("/twiml in enforce: the query string is part of the signed URL", async (t) => {
  const { app } = startApp(t, { mode: "enforce", authToken: "12345" });
  const query = "/twiml?source=test&attempt=2";
  assert.equal(
    (await postTwiml(app, { url: query, signature: FIXTURE_SIGNATURE }))
      .statusCode,
    200,
  );
  // The same signature without the query string, or for another query, does not fit.
  assert.equal(
    (await postTwiml(app, { url: "/twiml", signature: FIXTURE_SIGNATURE }))
      .statusCode,
    403,
  );
  assert.equal(
    (
      await postTwiml(app, {
        url: "/twiml?source=test&attempt=3",
        signature: FIXTURE_SIGNATURE,
      })
    ).statusCode,
    403,
  );
});

test("/twiml in enforce: PUBLIC_HOST wins over the Host header", async (t) => {
  const { app } = startApp(t, {
    mode: "enforce",
    authToken: TOKEN,
    publicHost: HOST,
  });
  const signature = twilioSignature(
    TOKEN,
    `https://${HOST}/twiml`,
    FIXTURE_FIELDS,
  );
  const response = await postTwiml(app, { host: "10.0.0.7:8080", signature });
  assert.equal(response.statusCode, 200);
  // The TwiML points at the WebSocket on the configured host as well.
  assert.equal(
    (await postTwiml(app, { host: "10.0.0.7:8080", signature: "bad" }))
      .statusCode,
    403,
  );
});

test("/twiml in enforce without PUBLIC_HOST: the forwarded host comes before Host", async (t) => {
  const { app } = startApp(t, { mode: "enforce", authToken: TOKEN });
  const signature = twilioSignature(
    TOKEN,
    `https://${HOST}/twiml`,
    FIXTURE_FIELDS,
  );
  const forwarded = await postTwiml(app, {
    host: "internal.local:3000",
    headers: { "x-forwarded-host": `${HOST}, proxy.local` },
    signature,
  });
  assert.equal(forwarded.statusCode, 200);
  assert.equal(
    (await postTwiml(app, { host: "internal.local:3000", signature }))
      .statusCode,
    403,
  );
});

test("/health is never checked", async (t) => {
  const { app, checks } = startApp(t, { mode: "enforce", authToken: TOKEN });
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(checks(), []);
});

test("report: a wrong signature goes through and is logged as a mismatch", async (t) => {
  const { app, lines, checks } = startApp(t, { mode: "report", authToken: TOKEN });
  const response = await postTwiml(app, { signature: "AAAA" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(checks(), ["/twiml report mismatch none"]);
  // A mismatch is a warning, so it stands out among the info lines of normal calls.
  assert.equal(parseLogs(lines).find((line) => line.event === "signature_check")?.level, "warn");
});

test("off: nothing is checked and nothing is logged", async (t) => {
  const { app, checks } = startApp(t, { mode: "off" });
  assert.equal((await postTwiml(app)).statusCode, 200);
  assert.deepEqual(checks(), []);
});

/**
 * Starts the app on a local port and returns what a simulated call needs to reach it with signatures made for `HOST`.
 *
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof resolveSignatureSettings>[0]} signature
 */
async function listen(t, signature) {
  const started = startApp(t, { publicHost: HOST, ...signature });
  const baseUrl = await started.app.listen({ port: 0, host: "127.0.0.1" });
  return { ...started, baseUrl };
}

/** @param {string} baseUrl @param {Record<string, string>} [headers] @param {string} [path] */
function openHandshake(baseUrl, headers = {}, path = "/ws") {
  const socket = new WebSocket(`${baseUrl.replace("http", "ws")}${path}`, {
    headers,
  });
  // A refused handshake is an expected outcome; terminating the socket afterwards must not raise.
  socket.on("error", () => {});
  return socket;
}

/**
 * How a handshake ended: the status of the HTTP answer that refused it, or "opened".
 *
 * @param {WebSocket} socket
 */
function handshakeOutcome(socket) {
  return Promise.race([
    once(socket, "unexpected-response").then(([, response]) => {
      /** @type {import("node:http").IncomingMessage} */ (response).resume();
      return /** @type {import("node:http").IncomingMessage} */ (response).statusCode;
    }),
    once(socket, "open").then(() => "opened"),
  ]);
}

test("WebSocket in enforce: a query string on the handshake is part of the signed URL", async (t) => {
  const { baseUrl } = await listen(t, { mode: "enforce", authToken: TOKEN });
  const without = openHandshake(baseUrl, { "x-twilio-signature": twilioSignature(TOKEN, `wss://${HOST}/ws`) }, "/ws?x=1");
  t.after(() => without.terminate());
  assert.equal(await handshakeOutcome(without), 403);
  const withQuery = openHandshake(baseUrl, { "x-twilio-signature": twilioSignature(TOKEN, `wss://${HOST}/ws?x=1`) }, "/ws?x=1");
  t.after(() => withQuery.terminate());
  assert.equal(await handshakeOutcome(withQuery), "opened");
});

test("the /ws handshake can stay on report while /twiml is enforced", async (t) => {
  const { app, baseUrl, checks } = await listen(t, { mode: "enforce", wsMode: "report", authToken: TOKEN });
  assert.equal((await postTwiml(app)).statusCode, 403);
  const socket = openHandshake(baseUrl);
  t.after(() => socket.terminate());
  assert.equal(await handshakeOutcome(socket), "opened");
  assert.deepEqual(checks(), ["/twiml enforce mismatch none", "/ws report mismatch none"]);
});

test("WebSocket in enforce: a handshake without or with a wrong signature is refused with 403 and no setup is processed", async (t) => {
  const { baseUrl, requests, lines, checks } = await listen(t, {
    mode: "enforce",
    authToken: TOKEN,
  });
  for (const headers of /** @type {Record<string, string>[]} */ ([
    {},
    { "x-twilio-signature": "AAAA" },
    { "x-twilio-signature": twilioSignature("wrong", `wss://${HOST}/ws`) },
  ])) {
    const socket = openHandshake(baseUrl, headers);
    t.after(() => socket.terminate());
    // Either the server refuses the upgrade with an HTTP answer, or (wrongly) the socket opens.
    const outcome = await Promise.race([
      once(socket, "unexpected-response").then(([, response]) => {
        /** @type {import("node:http").IncomingMessage} */ (response).resume();
        return /** @type {import("node:http").IncomingMessage} */ (response)
          .statusCode;
      }),
      once(socket, "open").then(() => "opened"),
    ]);
    assert.equal(outcome, 403);
    assert.notEqual(socket.readyState, WebSocket.OPEN);
  }
  assert.equal(requests.length, 0);
  assert.ok(!parseLogs(lines).some((line) => line.event === "call_started"), "a call was started");
  assert.deepEqual(checks(), ["/ws enforce mismatch none", "/ws enforce mismatch none", "/ws enforce mismatch none"]);
});

test("WebSocket in enforce: a whole simulated call works with the wss:// form", async (t) => {
  const { baseUrl, requests, checks } = await listen(t, {
    mode: "enforce",
    authToken: TOKEN,
  });
  const call = new SimulatedCall({
    baseUrl,
    authToken: TOKEN,
    // The simulator reaches the server over plain http; Twilio would have signed the https address.
    webhookSignatureUrl: `https://${HOST}/twiml`,
    wsSignatureUrl: `wss://${HOST}/ws`,
  });
  t.after(() => call.hangup());
  const setup = await call.setup();
  assert.equal(setup.relay, true);
  // The customer speaks first; only after her opening line does a prompt get a reply of its own.
  await call.nextUnprompted();
  const reply = await call.say("Hello");
  assert.equal(reply.text, "Hello caller.");
  assert.equal(requests.length, 1);
  assert.deepEqual(checks(), ["/twiml enforce valid https", "/ws enforce valid wss"]);
});

test("WebSocket in enforce: a whole simulated call works with the https:// form", async (t) => {
  const { baseUrl, checks } = await listen(t, {
    mode: "enforce",
    authToken: TOKEN,
  });
  const call = new SimulatedCall({
    baseUrl,
    authToken: TOKEN,
    webhookSignatureUrl: `https://${HOST}/twiml`,
    wsSignatureUrl: `https://${HOST}:443/ws`,
  });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted();
  assert.equal((await call.say("Hello")).text, "Hello caller.");
  assert.ok(checks().includes("/ws enforce valid https-with-port"));
});

test("WebSocket in report: a wrong signature connects and is logged as a mismatch", async (t) => {
  const { baseUrl, checks } = await listen(t, {
    mode: "report",
    authToken: TOKEN,
  });
  const socket = openHandshake(baseUrl, { "x-twilio-signature": "AAAA" });
  t.after(() => socket.terminate());
  await once(socket, "open");
  assert.deepEqual(checks(), ["/ws report mismatch none"]);
});

test("WebSocket in off: no signature needed", async (t) => {
  const { baseUrl, checks } = await listen(t, { mode: "off" });
  const socket = openHandshake(baseUrl);
  t.after(() => socket.terminate());
  await once(socket, "open");
  assert.deepEqual(checks(), []);
});

test("logs contain neither the token, nor a signature, nor a phone number", async (t) => {
  const { baseUrl, lines, checks } = await listen(t, {
    mode: "report",
    authToken: TOKEN,
  });
  const from = "+15555550142";
  const wrong = "d3JvbmctbG9nLXNpZ25hdHVyZQ==";
  // One valid call, one invalid request on each route.
  const call = new SimulatedCall({
    baseUrl,
    from,
    authToken: TOKEN,
    webhookSignatureUrl: `https://${HOST}/twiml`,
    wsSignatureUrl: `wss://${HOST}/ws`,
  });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted();
  await call.say("Hello");
  const bad = await fetch(`${baseUrl}/twiml?secret=query-value`, {
    method: "POST",
    headers: { ...FORM_HEADERS, "x-twilio-signature": wrong },
    body: new URLSearchParams({ From: from }),
  });
  assert.equal(bad.status, 200);
  const socket = openHandshake(baseUrl, { "x-twilio-signature": wrong });
  t.after(() => socket.terminate());
  await once(socket, "open");

  const valid = twilioSignature(TOKEN, `https://${HOST}/twiml`, { From: from });
  const output = lines.join("\n");
  assert.equal(checks().length, 4, "not every checked request was logged");
  for (const secret of [
    TOKEN,
    wrong,
    valid,
    from,
    "+1555",
    "query-value",
    HOST,
  ]) {
    assert.ok(!output.includes(secret), `the logs leak ${secret}`);
  }
});

// ---- /twiml: method, call SID and the public deployment without a token ----

/** @param {string} [callSid] */
const callForm = (callSid) => new URLSearchParams({ ...(callSid && { CallSid: callSid }), From: "+15555550100" }).toString();
/** @param {ReturnType<typeof startApp>["app"]} app @param {string} [callSid] */
const postCall = (app, callSid) =>
  app.inject({ method: "POST", url: "/twiml", headers: { ...FORM_HEADERS, host: HOST }, body: callForm(callSid) });
const REJECT = '<Reject reason="busy"/>';

test("/twiml without a token on a public host, while draining: still a plain rejection, not the restart status", async (t) => {
  const limits = createLimits({ limits: config.limits });
  const { app } = startApp(t, { publicHost: HOST }, limits);
  const drained = app.drain({ graceMs: 300 });
  const response = await postCall(app, "CA2222222222222222");
  assert.equal(response.statusCode, 200);
  assert.ok(response.body.includes(REJECT));
  assert.equal(limits.running, 0);
  await drained;
});

test("/twiml: other methods get 405 and touch no limit", async (t) => {
  const limits = createLimits({ limits: { ...config.limits, maxConcurrentCalls: 1 } });
  const { app } = startApp(t, { mode: "off" }, limits);
  for (const method of /** @type {const} */ (["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"])) {
    const response = await app.inject({ method, url: "/twiml?CallSid=CA1", headers: { host: HOST } });
    assert.equal(response.statusCode, 405, method);
  }
  assert.equal(limits.running, 0);
  // The one slot is still free for a real call.
  assert.match((await postCall(app, "CA1111111111111111")).body, /<ConversationRelay /);
  assert.equal(limits.running, 1);
});

test("/twiml: a POST without a call SID is rejected and counts nowhere", async (t) => {
  const limits = createLimits({ limits: { ...config.limits, maxConcurrentCalls: 1 } });
  const { app } = startApp(t, { mode: "off" }, limits);
  for (let i = 0; i < 5; i++) {
    const response = await postCall(app);
    assert.equal(response.statusCode, 200);
    assert.ok(response.body.includes(REJECT));
  }
  const empty = await app.inject({ method: "POST", url: "/twiml", headers: { host: HOST } });
  assert.ok(empty.body.includes(REJECT));
  assert.equal(limits.running, 0);
  assert.match((await postCall(app, "CA2222222222222222")).body, /<ConversationRelay /);
});

test("/twiml in enforce: an unsigned POST without a call SID learns nothing", async (t) => {
  const { app } = startApp(t, { mode: "enforce", authToken: TOKEN });
  const response = await postCall(app);
  assert.equal(response.statusCode, 403);
  assert.equal(response.body, "");
});

test("public host without a token and without a mode: calls are refused, the rest works", async (t) => {
  const limits = createLimits();
  const { app } = startApp(t, { publicHost: HOST }, limits);
  assert.equal((await app.inject({ method: "GET", url: "/health" })).statusCode, 200);
  const response = await postCall(app, "CA3333333333333333");
  assert.equal(response.statusCode, 200);
  assert.ok(response.body.includes(REJECT));
  assert.equal(limits.running, 0);
  const settings = resolveSignatureSettings({ publicHost: HOST });
  assert.equal(settings.refuseCalls, true);
  assert.match(settings.warning ?? "", /TWILIO_AUTH_TOKEN/);
});

test("public host without a token, TWILIO_SIGNATURE_MODE=off: calls are admitted as before", async (t) => {
  const limits = createLimits();
  const { app } = startApp(t, { publicHost: HOST, mode: "off" }, limits);
  assert.match((await postCall(app, "CA4444444444444444")).body, /<ConversationRelay /);
  assert.equal(limits.running, 1);
  const settings = resolveSignatureSettings({ publicHost: HOST, mode: "off" });
  assert.equal(settings.refuseCalls, false);
  assert.equal(settings.mode, "off");
});

test("no public host, no token: nothing changes", () => {
  const settings = resolveSignatureSettings({});
  assert.equal(settings.refuseCalls, false);
  assert.equal(resolveSignatureSettings({ publicHost: HOST, authToken: TOKEN }).refuseCalls, false);
});

test("server.js on a public host without a token starts, logs one config_warning and rejects calls", async (t) => {
  const port = await new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = /** @type {import("node:net").AddressInfo} */ (probe.address());
      probe.close(() => resolve(free));
    });
  });
  const secret = "secret-llm-key-for-test";
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/server.js", import.meta.url))], {
    // An empty directory, so no .env of the developer is read.
    cwd: mkdtempSync(`${tmpdir()}/signature-test-`),
    env: { PATH: process.env.PATH, PORT: String(port), PUBLIC_HOST: HOST, LLM_API_KEY: secret },
  });
  t.after(() => child.kill());
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  // Up to 20 seconds for a slow runner, but stop at once if the child died.
  for (let i = 0; i < 200 && child.exitCode === null && !output.includes("server_started"); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(child.exitCode, null, "the server is still running");
  assert.ok(output.includes("server_started"), "the server started");

  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const response = await fetch(`${base}/twiml`, {
    method: "POST",
    headers: FORM_HEADERS,
    body: callForm("CA5555555555555555"),
  });
  assert.ok((await response.text()).includes(REJECT));

  const warnings = output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter((line) => line.event === "config_warning" && line.reason.includes("TWILIO_AUTH_TOKEN"));
  assert.equal(warnings.length, 1, "one warning names the missing token");
  assert.ok(!output.includes(secret));
});
