// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { twilioSignature } from "../sim/signature.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { buildApp } from "../src/app.js";
import {
  computeSignature,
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
});

// ---- configuration ----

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
 */
function startApp(t, signature) {
  const lines = captureLogs(t);
  const { client, requests } = fakeClaude([{ deltas: ["Hello ", "caller."] }]);
  const app = buildApp({
    client,
    signature: resolveSignatureSettings(signature),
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

/** @param {string} baseUrl @param {Record<string, string>} [headers] */
function openHandshake(baseUrl, headers = {}) {
  const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/ws`, {
    headers,
  });
  // A refused handshake is an expected outcome; terminating the socket afterwards must not raise.
  socket.on("error", () => {});
  return socket;
}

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
