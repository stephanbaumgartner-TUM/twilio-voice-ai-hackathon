// @ts-check
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { buildApp } from "../src/app.js";
import { OPENING_LINE } from "../src/characters/customer-dana.js";
import { FIRST_TIME_GREETING as WELCOME_GREETING } from "../src/characters/supervisor.js";
import { validateScript } from "../sim/script.js";
import { twilioSignature } from "../sim/signature.js";
import { SimulatedCall, connectableUrl } from "../sim/simulated-call.js";
import { percentile, summarizeLatency } from "../sim/stats.js";
import { parseTwiml } from "../sim/twiml.js";
import { errorDescription, messageProblem } from "../sim/validate.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude, until } from "./fake-claude.js";
import { baseCode } from "./band-codes.js";

const CLI = fileURLToPath(new URL("../sim/cli.js", import.meta.url));
const HELLO_SCRIPT = fileURLToPath(new URL("../sim/scripts/hello.json", import.meta.url));

/**
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 */
async function startApp(t, script) {
  const lines = captureLogs(t, "debug");
  // The events written so far, by name.
  const logged = { has: (/** @type {string} */ event) => lines.some((line) => JSON.parse(line).event === event) };
  const { client, requests } = fakeClaude(script);
  const app = buildApp({ client });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  return { baseUrl, requests, logged };
}

/** @param {import("node:test").TestContext} t @param {string} baseUrl */
function startCall(t, baseUrl) {
  const call = new SimulatedCall({ baseUrl });
  t.after(() => call.hangup());
  return call;
}

/**
 * A stand-in for a server, for behaviour the app of this repository does not have (yet).
 *
 * @param {import("node:test").TestContext} t
 * @param {object} [options]
 * @param {string} [options.relay] Attributes and children of <ConversationRelay>, after `url`.
 * @param {number} [options.status] Status of the answer to the webhook.
 * @param {(socket: import("ws").WebSocket, message: any) => void} [options.onMessage] Called for every message of the simulator.
 */
async function startStub(t, { relay = "/>", status = 200, onMessage = () => {} } = {}) {
  /** @type {any[]} */
  const fromSimulator = [];
  /** @type {{ webhook: import("node:http").IncomingHttpHeaders, handshake: import("node:http").IncomingHttpHeaders, body: string }} */
  const seen = { webhook: {}, handshake: {}, body: "" };
  const http = createServer((request, response) => {
    seen.webhook = request.headers;
    request.on("data", (chunk) => (seen.body += chunk));
    request.on("end", () => {
      response.statusCode = status;
      response.setHeader("content-type", "text/xml");
      response.end(`<Response><Connect><ConversationRelay url="wss://stub.example.com/ws" ${relay}</Connect></Response>`);
    });
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (socket, request) => {
    seen.handshake = request.headers;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      fromSimulator.push(message);
      onMessage(socket, message);
    });
  });
  t.after(() => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    http.close();
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (http.address());
  return { baseUrl: `http://127.0.0.1:${port}`, fromSimulator, seen };
}

/** @param {import("ws").WebSocket} socket @param {Record<string, unknown>[]} messages */
function send(socket, ...messages) {
  for (const message of messages) socket.send(JSON.stringify(message));
}

/** A port on which nothing listens. */
async function closedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Fails instead of hanging the whole test run when a promise never settles.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {string} what
 * @returns {Promise<T>}
 */
function soon(promise, what) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish`)), 2000);
  });
  return /** @type {Promise<T>} */ (Promise.race([promise, late])).finally(() => clearTimeout(timer));
}

test("a full call: setup, prompt, complete reply with time to first token", async (t) => {
  const { baseUrl, requests } = await startApp(t, [{ deltas: ["Hello ", "caller."] }]);
  const call = startCall(t, baseUrl);

  const setup = await call.setup();
  assert.equal(setup.relay, true);
  assert.equal(setup.welcomeGreeting, WELCOME_GREETING);
  assert.deepEqual(
    setup.languages?.map((language) => language.code),
    ["en-GB", "en-US", "en-NZ", "en-ZA", "en-AU", "en-SG", "en-PH", "en-IN", "en-HK", "en-NG"],
  );
  // The customer is put through and speaks first, in her voice.
  const opening = await call.nextUnprompted();
  assert.equal(opening.text, OPENING_LINE);
  assert.equal(baseCode(opening.lang), "en-US");
  assert.match(call.callSid, /^CA[0-9a-f]{32}$/);

  const reply = await call.say("Hi there");
  assert.equal(reply.text, "Hello caller.");
  assert.equal(baseCode(reply.lang), "en-US");
  assert.equal(reply.interrupted, false);
  assert.equal(typeof reply.timeToFirstTokenMs, "number");
  assert.ok(/** @type {number} */ (reply.timeToFirstTokenMs) >= 0);
  assert.deepEqual(requests[0].messages.at(-1), { role: "user", content: "[mood: 7]\nHi there" });
  assert.deepEqual(
    call.received.map((message) => message.type),
    ["text", "text", "text", "text"],
  );
  assert.deepEqual(call.protocolErrors, []);
  assert.deepEqual(call.warnings, []);
});

test("interrupting a running reply cuts the history down to what was heard", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  const { baseUrl, requests, logged } = await startApp(t, [
    { deltas: ["Hello ", "there, ", "friend."], gate: /** @type {Promise<void>} */ (gate) },
    { deltas: ["Sure."] },
  ]);
  t.after(release);
  const call = startCall(t, baseUrl);
  await call.setup();
  await call.nextUnprompted();

  const first = call.say("Hi", {
    onToken: (_token, textSoFar) => {
      if (textSoFar === "Hello ") call.interrupt("Hello ");
    },
  });
  const interrupted = await first;
  assert.equal(interrupted.interrupted, true);
  assert.ok(logged.has("caller_interrupted"));

  const second = await call.say("Go on");
  assert.equal(second.text, "Sure.");
  assert.deepEqual(requests[1].messages.slice(2), [
    { role: "user", content: "[mood: 7]\nHi" },
    { role: "assistant", content: "Hello " },
    { role: "user", content: "[mood: 7]\nGo on" },
  ]);
});

test("a key press reaches the server only when the TwiML turns on DTMF detection", async (t) => {
  // Without the attribute, Twilio sends no key presses (the server's own TwiML turns detection on, see test/returning-callers.test.js).
  const plain = await startStub(t, { relay: "/>" });
  const withoutDetection = startCall(t, plain.baseUrl);
  await withoutDetection.setup();
  assert.equal(withoutDetection.dtmf("5"), false);
  assert.throws(() => withoutDetection.dtmf("55"), /Not a DTMF digit/);
  await withoutDetection.hangup();
  assert.equal(plain.fromSimulator.some((message) => message.type === "dtmf"), false);

  const stub = await startStub(t, { relay: `dtmfDetection="true"/>` });
  const withDetection = startCall(t, stub.baseUrl);
  await withDetection.setup();
  assert.equal(withDetection.dtmf("#"), true);
  await until(() => stub.fromSimulator.length === 2);
  assert.deepEqual(stub.fromSimulator[1], { type: "dtmf", digit: "#" });
});

test("hanging up ends the call on the server and in the simulator", async (t) => {
  const { baseUrl, logged } = await startApp(t, []);
  const call = startCall(t, baseUrl);
  await call.setup();
  assert.equal(call.ended, null);

  await call.hangup();
  assert.deepEqual(call.ended, { by: "caller" });
  await until(() => logged.has("call_ended"));
  await assert.rejects(() => call.say("anyone?"), /not connected/);
});

test("TwiML without ConversationRelay is reported and opens no socket", async (t) => {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "text/xml");
    response.end(`<Response><Reject reason="busy"/></Response>`);
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());

  const call = new SimulatedCall({ baseUrl: `http://127.0.0.1:${address.port}` });
  const setup = await call.setup();
  assert.equal(setup.relay, false);
  assert.deepEqual(setup.verbs, ["Reject"]);
  assert.deepEqual(call.ended, { by: "twiml" });
  await call.closed;
});

test("an end message from the server closes the socket", async (t) => {
  // The server of this repository never sends `end` yet.
  const stub = await startStub(t, {
    relay: `language="en-US"><Language code="en-US" voice="Joanna"/></ConversationRelay>`,
    onMessage: (socket, message) => {
      if (message.type === "prompt") send(socket, { type: "end", handoffData: '{"reason":"done"}' });
    },
  });
  const call = startCall(t, stub.baseUrl);
  const setup = await call.setup();
  assert.deepEqual(setup.languages, [{ code: "en-US", voice: "Joanna" }]);
  const pending = call.say("bye").catch((error) => error);
  await soon(call.closed, "the call");

  assert.deepEqual(call.ended, { by: "server", handoffData: '{"reason":"done"}' });
  assert.match(String(await pending), /ended before the reply was complete/);
  assert.deepEqual(call.protocolErrors, []);
});

test("setup carries the documented fields, the TwiML's parameters and the transcription language", async (t) => {
  const stub = await startStub(t, {
    relay:
      `language="en-US" transcriptionLanguage="de-DE"><Parameter name="callReference" value="a &amp; b"/>` +
      `</ConversationRelay>`,
    onMessage: (socket, message) => {
      if (message.type === "prompt") send(socket, { type: "text", token: "Ja.", last: true });
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();
  await call.say("Hallo");

  const [setup, prompt] = stub.fromSimulator;
  // The fields of the example in Twilio's documentation of the setup message.
  assert.deepEqual(Object.keys(setup).sort(), [
    "accountSid",
    "callSid",
    "callStatus",
    "callType",
    "callerName",
    "customParameters",
    "direction",
    "forwardedFrom",
    "from",
    "parentCallSid",
    "sessionId",
    "to",
    "type",
  ]);
  assert.equal(setup.callSid, call.callSid);
  assert.deepEqual(setup.customParameters, { callReference: "a & b" });
  // transcriptionLanguage overrides language.
  assert.deepEqual(prompt, { type: "prompt", voicePrompt: "Hallo", lang: "de-DE", last: true });
});

test("a call that cannot be set up fails with the reason, and hanging up still returns", async (t) => {
  const refused = new SimulatedCall({ baseUrl: `http://127.0.0.1:${await closedPort()}` });
  await assert.rejects(() => refused.setup(), /POST http:\/\/127\.0\.0\.1:\d+\/twiml failed: ECONNREFUSED/);
  await soon(refused.hangup(), "hangup after a refused connection");
  await soon(refused.closed, "the refused call");
  assert.deepEqual(refused.ended, { by: "connection" });

  const stub = await startStub(t, { status: 403 });
  const forbidden = new SimulatedCall({ baseUrl: stub.baseUrl });
  await assert.rejects(() => forbidden.setup(), /answered 403/);
  await soon(forbidden.hangup(), "hangup after a 403");

  const never = new SimulatedCall({ baseUrl: stub.baseUrl });
  await soon(never.hangup(), "hangup before setup");
});

test("a webhook that never answers is given up on", async (t) => {
  const silent = createServer(() => {});
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (silent.address());

  const call = new SimulatedCall({ baseUrl: `http://127.0.0.1:${port}`, setupTimeoutMs: 50 });
  await assert.rejects(() => soon(call.setup(), "setup"), /failed: .*timeout/i);
  await soon(call.hangup(), "hangup after a timeout");
});

test("what the server says on its own is not taken for the reply to a prompt", async (t) => {
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      // An opening line that is still being spoken when the caller starts to talk:
      // it only ends once the prompt is there.
      if (message.type === "setup") send(socket, { type: "text", token: "Opening ", last: false });
      if (message.type === "prompt") {
        send(socket, { type: "text", token: "line.", last: true });
        setTimeout(() => send(socket, { type: "text", token: "Real reply.", last: true }), 120);
      }
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();
  await until(() => call.received.length === 1);

  /** @type {string[]} */
  const tokensOfReply = [];
  const reply = await call.say("hello", { onToken: (token) => tokensOfReply.push(token) });

  assert.equal(reply.text, "Real reply.");
  assert.deepEqual(tokensOfReply, ["Real reply."]);
  // Measured from the prompt, so the opening line's tokens must not count.
  assert.ok(/** @type {number} */ (reply.timeToFirstTokenMs) >= 100, `first token after ${reply.timeToFirstTokenMs} ms`);
  assert.deepEqual(call.unprompted, [{ text: "Opening line.", lang: undefined }]);
  assert.deepEqual(await call.nextUnprompted(), { text: "Opening line.", lang: undefined });
});

test("nextUnprompted waits for the server to speak and fails when the call ends first", async (t) => {
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      if (message.type === "dtmf") send(socket, { type: "text", token: "Are you still there?", lang: "en-US", last: true });
    },
    relay: `dtmfDetection="true"/>`,
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();

  await assert.rejects(() => call.nextUnprompted({ timeoutMs: 30 }), /said nothing on its own within 30 ms/);
  const waiting = call.nextUnprompted();
  call.dtmf("1");
  assert.deepEqual(await soon(waiting, "the unprompted line"), { text: "Are you still there?", lang: "en-US" });

  const never = call.nextUnprompted().catch((error) => error);
  await call.hangup();
  assert.match(String(await never), /call has ended/);
  await assert.rejects(() => call.nextUnprompted(), /call has ended/);
});

test("a reply that misses its deadline is not taken for the next reply", async (t) => {
  let prompts = 0;
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      if (message.type !== "prompt") return;
      const text = ++prompts === 1 ? "Late." : "Second.";
      setTimeout(() => send(socket, { type: "text", token: text, last: true }), prompts === 1 ? 120 : 10);
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();

  await assert.rejects(() => call.say("first", { timeoutMs: 40 }), /No complete reply within 40 ms/);
  assert.deepEqual(await soon(call.nextUnprompted(), "the late reply"), { text: "Late.", lang: undefined });
  assert.equal((await call.say("second")).text, "Second.");
});

test("after a reply missed its deadline, the server's abort of it is not the next reply", async (t) => {
  // The first model request never produces a token. When the second prompt arrives, the server
  // gives up on the first turn with an empty `last` and only then answers.
  const never = new Promise(() => {});
  const { baseUrl } = await startApp(t, [{ deltas: [], gate: /** @type {Promise<void>} */ (never) }, { deltas: ["Second."] }]);
  const call = startCall(t, baseUrl);
  await call.setup();
  await call.nextUnprompted();

  await assert.rejects(() => call.say("first", { timeoutMs: 40 }), /No complete reply within 40 ms/);
  const reply = await soon(call.say("second"), "the second reply");
  assert.equal(reply.text, "Second.");
  assert.equal(reply.interrupted, false);
  assert.deepEqual(call.unprompted.map((utterance) => utterance.text), [OPENING_LINE]);
});

test("a reply cut off before its first word still ends, as interrupted", async (t) => {
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      if (message.type === "interrupt") send(socket, { type: "text", token: "", last: true });
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();

  const pending = call.say("hello");
  call.interrupt("");
  assert.deepEqual(await soon(pending, "the interrupted reply"), {
    text: "",
    lang: undefined,
    timeToFirstTokenMs: null,
    interrupted: true,
  });
});

test("a WebSocket that never completes its handshake is given up on", async (t) => {
  const http = createServer((_request, response) => {
    response.setHeader("content-type", "text/xml");
    response.end(`<Response><Connect><ConversationRelay url="wss://stub.example.com/ws"/></Connect></Response>`);
  });
  /** @type {import("node:stream").Duplex[]} */
  const held = [];
  http.on("upgrade", (_request, socket) => held.push(socket));
  t.after(() => {
    for (const socket of held) socket.destroy();
    http.close();
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (http.address());

  const call = new SimulatedCall({ baseUrl: `http://127.0.0.1:${port}`, setupTimeoutMs: 50 });
  await assert.rejects(() => soon(call.setup(), "setup"), /WebSocket ws:\/\/127\.0\.0\.1:\d+\/ws failed/);
  await soon(call.hangup(), "hangup after a handshake timeout");
  assert.deepEqual(call.ended, { by: "connection" });
  await assert.rejects(() => new SimulatedCall().nextUnprompted(), /not connected/);
});

test("a config message can turn DTMF detection on during the call", async (t) => {
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      if (message.type === "prompt") {
        send(socket, { type: "config", session: { dtmfDetection: true } }, { type: "text", token: "Press a key.", last: true });
      }
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();
  assert.equal(call.dtmf("1"), false);
  await call.say("menu");
  assert.equal(call.dtmf("2"), true);
  await until(() => stub.fromSimulator.some((message) => message.type === "dtmf"));
  assert.deepEqual(stub.fromSimulator.at(-1), { type: "dtmf", digit: "2" });
  assert.deepEqual(call.protocolErrors, []);
});

test("the voice of a reply is the lang of its first token", async (t) => {
  /** @type {Record<string, Record<string, unknown>[]>} */
  const replies = {
    first: [
      { type: "text", token: "Guten ", lang: "de-DE" },
      { type: "text", token: "Tag.", lang: "en-US", last: true },
    ],
    later: [
      { type: "text", token: "Good " },
      { type: "text", token: "day.", lang: "de-DE", last: true },
    ],
    undeclared: [{ type: "text", token: "Bonjour.", lang: "fr-FR", last: true }],
  };
  const stub = await startStub(t, {
    relay: `language="en-US"><Language code="en-US" voice="a"/><Language code="de-DE" voice="b"/></ConversationRelay>`,
    onMessage: (socket, message) => {
      if (message.type === "prompt") send(socket, ...(replies[message.voicePrompt] ?? []));
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();

  assert.equal((await call.say("first")).lang, "de-DE");
  // Twilio ignores lang on later tokens, so this reply is spoken in the session's voice.
  assert.equal((await call.say("later")).lang, undefined);
  assert.deepEqual(call.warnings, []);

  assert.equal((await call.say("undeclared")).lang, "fr-FR");
  assert.equal(call.warnings.length, 1);
  assert.match(/** @type {string} */ (call.warnings[0]), /lang "fr-FR".*no <Language> element.*64106/);
});

test("messages Twilio would reject are reported, answered with an error and not acted on", async (t) => {
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      if (message.type !== "prompt") return;
      send(socket, { type: "text", token: "Lost ", last: "false" }, { type: "text", token: "words. ", final: true });
      socket.send("not JSON at all");
      send(socket, { type: "speak", text: "Hello" }, { type: "text", token: "Heard.", last: true });
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();

  const reply = await call.say("hi");
  assert.equal(reply.text, "Heard.");
  assert.deepEqual(call.protocolErrors, [
    'text: invalid value for "last"',
    'text: unexpected field "final"',
    "not JSON",
    'unknown type "speak"',
  ]);
  await until(() => stub.fromSimulator.filter((message) => message.type === "error").length === 4);
  assert.deepEqual(stub.fromSimulator[2], {
    type: "error",
    description: 'Invalid message received, code: 64107, type: text, error: text: invalid value for "last"',
  });
});

test("messageProblem follows the documented fields of each message", () => {
  for (const valid of [
    { type: "text", token: "" },
    { type: "text", token: "Hi", last: true, lang: "en-US", interruptible: false, preemptible: true },
    { type: "play", source: "https://example.com/tone.mp3", loop: 2 },
    { type: "sendDigits", digits: "9ww12#*" },
    { type: "language", ttsLanguage: "sv-SE" },
    { type: "config", session: { dtmfDetection: true } },
    { type: "hints", hints: "" },
    { type: "end" },
    { type: "end", handoffData: "{}" },
  ]) {
    assert.equal(messageProblem(valid), null, JSON.stringify(valid));
  }
  assert.equal(messageProblem(null), "not a JSON object");
  assert.equal(messageProblem([]), "not a JSON object");
  assert.equal(messageProblem({ token: "Hi" }), "unknown type undefined");
  assert.equal(messageProblem({ type: "text" }), 'text: "token" is required');
  assert.equal(messageProblem({ type: "text", token: null }), 'text: "token" is required');
  assert.equal(messageProblem({ type: "text", token: 5 }), 'text: invalid value for "token"');
  assert.equal(messageProblem({ type: "play", source: "tone.mp3" }), 'play: invalid value for "source"');
  assert.equal(messageProblem({ type: "sendDigits", digits: "" }), 'sendDigits: invalid value for "digits"');
  assert.equal(messageProblem({ type: "language", hints: "a" }), 'language: needs "ttsLanguage" or "transcriptionLanguage"');
  assert.equal(
    messageProblem({ type: "language", ttsLanguage: "de-DE", hints: "a" }),
    'language: "hints" requires "transcriptionLanguage"',
  );
  assert.equal(
    messageProblem({ type: "language", transcriptionLanguage: "de-DE", voice: "a" }),
    'language: "voice" requires "ttsLanguage"',
  );
  for (const empty of [{ type: "config" }, { type: "config", session: {} }, { type: "config", language: [] }]) {
    assert.equal(messageProblem(empty), 'config: needs at least one setting in "language" or "session"');
  }
  // Names every object inherits are unknown fields like any other, and must not crash the check.
  assert.equal(messageProblem({ type: "text", token: "x", constructor: 1 }), 'text: unexpected field "constructor"');
  assert.equal(
    messageProblem(JSON.parse('{"type":"text","token":"x","__proto__":1}')),
    'text: unexpected field "__proto__"',
  );
  assert.equal(messageProblem({ type: "end", handoffData: { reason: "x" } }), 'end: invalid value for "handoffData"');
});

test("the error a rejected message is answered with carries the documented code", () => {
  assert.match(errorDescription('text: unexpected field "x"', "text"), /code: 64107, type: text, error: /);
  assert.match(errorDescription('text: invalid value for "interruptible"', "text"), /code: 64101/);
  assert.match(errorDescription("not JSON", undefined), /^Invalid message received, code: 64107, error: not JSON$/);
  for (const type of ["config", "hints", "language"]) assert.doesNotMatch(errorDescription("problem", type), /code/);
});

test("an interruption reports what was heard and for how long the reply had been playing", async (t) => {
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      if (message.type === "prompt") send(socket, { type: "text", token: "One two three", last: false });
      if (message.type === "interrupt") send(socket, { type: "text", token: "", last: true });
    },
  });
  const call = startCall(t, stub.baseUrl);
  await call.setup();

  const reply = await call.say("count", {
    onToken: () => setTimeout(() => call.interrupt("One two"), 30),
  });
  assert.equal(reply.interrupted, true);
  const interrupt = stub.fromSimulator.find((message) => message.type === "interrupt");
  assert.equal(interrupt.utteranceUntilInterrupt, "One two");
  assert.ok(interrupt.durationUntilInterruptMs >= 20 && interrupt.durationUntilInterruptMs < 2000);
  assert.deepEqual(Object.keys(interrupt).sort(), ["durationUntilInterruptMs", "type", "utteranceUntilInterrupt"]);
});

test("both requests carry a signature when an auth token is given", async (t) => {
  const stub = await startStub(t);
  const call = new SimulatedCall({ baseUrl: stub.baseUrl, authToken: "test-token" });
  t.after(() => call.hangup());
  await call.setup();
  await until(() => stub.fromSimulator.length === 1);

  const fields = Object.fromEntries(new URLSearchParams(stub.seen.body));
  assert.equal(fields.CallSid, call.callSid);
  assert.equal(stub.seen.webhook["x-twilio-signature"], twilioSignature("test-token", `${stub.baseUrl}/twiml`, fields));
  // Which URL Twilio signs for the handshake is not documented; this is the simulator's default.
  assert.equal(stub.seen.handshake["x-twilio-signature"], twilioSignature("test-token", "wss://stub.example.com/ws"));

  const unsigned = startCall(t, stub.baseUrl);
  await unsigned.setup();
  assert.equal(stub.seen.webhook["x-twilio-signature"], undefined);
});

test("twilioSignature agrees with Twilio's helper library", () => {
  // Expected values computed with getExpectedTwilioSignature of the official `twilio` package, version 6.4.0.
  // Twilio's documentation describes the algorithm but shows no example that includes the auth token.
  // https://www.twilio.com/docs/usage/webhooks/webhooks-security
  const params = {
    To: "+15555550101",
    Digits: "1234",
    From: "+15555550100",
    Caller: "+15555550100",
    CallSid: "CA1234567890ABCDE",
  };
  assert.equal(
    twilioSignature("12345", "https://voice.example.com/twiml?source=test&attempt=2", params),
    "DeQoM7L3l2KwAWvEK6HQTxHbrbw=",
  );
  assert.equal(twilioSignature("12345", "wss://voice.example.com/ws"), "LmFyXn27n8HDev4KdDwfsgkrc9Y=");
});

test("a wss URL from the TwiML is rewritten to a local base URL", () => {
  assert.equal(connectableUrl("wss://abc.ngrok.app/ws", "http://127.0.0.1:8080"), "ws://127.0.0.1:8080/ws");
  assert.equal(connectableUrl("wss://abc.ngrok.app/ws", "https://abc.ngrok.app"), "wss://abc.ngrok.app/ws");
});

test("parseTwiml reads attributes, languages and other verbs", () => {
  const relay = parseTwiml(
    `<Response><Connect><ConversationRelay url="wss://h/ws" welcomeGreeting="Hi &amp; welcome" language="en-US">` +
      `<Language code="en-US" ttsProvider="Google" voice="a"/><Language code="de-DE" voice="b"></Language>` +
      `</ConversationRelay></Connect></Response>`,
  );
  assert.equal(relay.relay?.welcomeGreeting, "Hi & welcome");
  assert.deepEqual(relay.relay?.languages, [
    { code: "en-US", ttsProvider: "Google", voice: "a" },
    { code: "de-DE", voice: "b" },
  ]);
  assert.deepEqual(relay.relay?.parameters, {});
  const withParameters = parseTwiml(
    `<Response><Connect><ConversationRelay url="wss://h/ws"><Parameter name="level" value="2"/>` +
      `<Parameter name="returning" value="yes"></Parameter></ConversationRelay></Connect></Response>`,
  );
  assert.deepEqual(withParameters.relay?.parameters, { level: "2", returning: "yes" });
  const say = parseTwiml(`<Response><Say>Sorry, closed.</Say><Hangup/></Response>`);
  assert.equal(say.relay, null);
  assert.deepEqual(say.verbs, ["Say", "Hangup"]);
  assert.equal(say.spoken, "Sorry, closed.");
});

test("percentiles use the nearest rank", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([7], 95), 7);
  const values = [50, 10, 40, 20, 30];
  assert.equal(percentile(values, 50), 30);
  assert.equal(percentile(values, 95), 50);
  assert.equal(percentile(values, 0), 10);
  assert.deepEqual(values, [50, 10, 40, 20, 30], "the input is not reordered");
  assert.deepEqual(summarizeLatency([100, null, 300]), { turns: 3, p50: 100, p95: 300 });
});

test("scripts are validated with helpful messages", () => {
  assert.equal(
    validateScript([{ say: "hi", interruptAfterChars: 5 }, { dtmf: "#" }, { silence: 1.5 }, { hangup: true }]).length,
    4,
  );
  assert.throws(() => validateScript({}), /must be a JSON array/);
  assert.throws(() => validateScript([]), /no steps/);
  assert.throws(() => validateScript([{ say: "ok" }, { wait: 3 }]), /Step 2: needs exactly one of/);
  assert.throws(() => validateScript([{ say: "ok", silence: 1 }]), /Step 1: needs exactly one of/);
  assert.throws(() => validateScript([{ say: "" }]), /"say" must be a non-empty string/);
  assert.throws(() => validateScript([{ say: "x", interruptAfterChars: 0 }]), /positive whole number/);
  assert.throws(() => validateScript([{ dtmf: "12" }]), /single key/);
  assert.throws(() => validateScript([{ silence: -1 }]), /between 0 and 600/);
  assert.throws(() => validateScript([{ hangup: false }]), /"hangup" must be true/);
  assert.throws(() => validateScript([{ dtmf: "1", extra: 1 }]), /unknown field "extra"/);
  assert.throws(() => validateScript(["hi"]), /must be an object/);
});

test("the command line plays a script against the built-in stand-in and prints the latency summary", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, "--fake", HELLO_SCRIPT]);
  assert.match(stdout, /agent> .*\(first token after \d+ ms, en-\w+, interrupted\)/);
  assert.match(stdout, /\[key 5\]\n/);
  assert.doesNotMatch(stdout, /not sent/);
  assert.match(stdout, /Turns: 3\nTime to first token: p50 \d+ ms, p95 \d+ ms\nCall ended by: caller/);
  assert.doesNotMatch(stdout, /would have rejected/);
});

test("the command line says why it could not reach the server", async () => {
  const run = promisify(execFile)(process.execPath, [CLI, "--url", `http://127.0.0.1:${await closedPort()}`, HELLO_SCRIPT]);
  const failure = await run.then(
    () => assert.fail("the run should have failed"),
    (error) => error,
  );
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /POST http:\/\/127\.0\.0\.1:\d+\/twiml failed: ECONNREFUSED/);
});

test("the command line fails a run in which the server sent what Twilio rejects, and accepts a call the server ends", async (t) => {
  let prompts = 0;
  const stub = await startStub(t, {
    onMessage: (socket, message) => {
      if (message.type === "setup") send(socket, { type: "text", token: "Welcome to the shift.", last: true });
      if (message.type !== "prompt") return;
      if (++prompts === 1) send(socket, { type: "text", token: "Lost.", final: true }, { type: "text", token: "Heard.", last: true });
      else send(socket, { type: "end" });
    },
  });
  const script = join(mkdtempSync(join(tmpdir(), "sim-test-")), "script.json");
  // The pause lets the opening line arrive before the caller speaks; without it, that line would pass for the first reply.
  writeFileSync(script, JSON.stringify([{ silence: 0.3 }, { say: "one" }, { say: "two" }, { say: "never said" }]));

  const failure = await promisify(execFile)(process.execPath, [CLI, "--url", stub.baseUrl, script]).then(
    () => assert.fail("the run should have failed"),
    (error) => error,
  );
  assert.equal(failure.code, 1);
  assert.match(failure.stdout, /agent> Welcome to the shift\. {2}\(unprompted\)/);
  assert.match(failure.stdout, /agent> Heard\./);
  assert.doesNotMatch(failure.stdout, /never said/);
  assert.match(failure.stdout, /Turns: 1\n.*\nCall ended by: server/);
  assert.match(failure.stdout, /Messages Twilio would have rejected: 1\n {2}text: unexpected field "final"/);
});
