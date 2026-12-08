// @ts-check
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { buildApp } from "../src/app.js";
import { WELCOME_GREETING } from "../src/persona.js";
import { validateScript } from "../sim/script.js";
import { twilioSignature } from "../sim/signature.js";
import { SimulatedCall, connectableUrl } from "../sim/simulated-call.js";
import { percentile, summarizeLatency } from "../sim/stats.js";
import { parseTwiml } from "../sim/twiml.js";
import { fakeClaude, until } from "./fake-claude.js";

/**
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 */
async function startApp(t, script) {
  /** @type {string[]} */
  const logged = [];
  t.mock.method(console, "log", (/** @type {unknown[]} */ ...args) => logged.push(args.join(" ")));
  t.mock.method(console, "warn", () => {});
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

test("a full call: setup, prompt, complete reply with time to first token", async (t) => {
  const { baseUrl, requests } = await startApp(t, [{ deltas: ["Hello ", "caller."] }]);
  const call = startCall(t, baseUrl);

  const setup = await call.setup();
  assert.equal(setup.relay, true);
  assert.equal(setup.welcomeGreeting, WELCOME_GREETING);
  assert.equal(setup.languages?.length, 0);
  assert.match(call.callSid, /^CA[0-9a-f]{32}$/);

  const reply = await call.say("Hi there");
  assert.equal(reply.text, "Hello caller.");
  assert.equal(reply.interrupted, false);
  assert.equal(typeof reply.timeToFirstTokenMs, "number");
  assert.ok(/** @type {number} */ (reply.timeToFirstTokenMs) >= 0);
  assert.deepEqual(requests[0].messages, [{ role: "user", content: "Hi there" }]);
  assert.deepEqual(
    call.received.map((message) => message.type),
    ["text", "text", "text"],
  );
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

  const first = call.say("Hi", {
    onToken: (_token, textSoFar) => {
      if (textSoFar === "Hello ") call.interrupt("Hello ");
    },
  });
  const interrupted = await first;
  assert.equal(interrupted.interrupted, true);
  assert.ok(logged.includes("Caller interrupted"));

  const second = await call.say("Go on");
  assert.equal(second.text, "Sure.");
  assert.deepEqual(requests[1].messages, [
    { role: "user", content: "Hi" },
    { role: "assistant", content: "Hello " },
    { role: "user", content: "Go on" },
  ]);
});

test("DTMF reaches the server", async (t) => {
  const { baseUrl, logged } = await startApp(t, []);
  const call = startCall(t, baseUrl);
  await call.setup();
  call.dtmf("5");
  await until(() => logged.includes("DTMF received"));
  assert.throws(() => call.dtmf("55"), /Not a DTMF digit/);
});

test("hanging up ends the call on the server and in the simulator", async (t) => {
  const { baseUrl, logged } = await startApp(t, []);
  const call = startCall(t, baseUrl);
  await call.setup();
  assert.equal(call.ended, null);

  await call.hangup();
  assert.deepEqual(call.ended, { by: "caller" });
  await until(() => logged.some((line) => /Call \.\.\.\w+ ended/.test(line)));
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
  // The server of this repository never sends `end` yet, so a stub plays the server.
  const http = createServer((_request, response) => {
    const { port } = /** @type {import("node:net").AddressInfo} */ (http.address());
    response.setHeader("content-type", "text/xml");
    response.end(
      `<Response><Connect><ConversationRelay url="wss://stub.example.com/ws" language="en-US">` +
        `<Language code="en-US" voice="Joanna"/></ConversationRelay></Connect></Response><!-- ${port} -->`,
    );
  });
  const wss = new WebSocketServer({ server: http });
  t.after(() => {
    wss.close();
    http.close();
  });
  /** @type {any[]} */
  const fromSimulator = [];
  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      fromSimulator.push(message);
      if (message.type === "prompt") socket.send(JSON.stringify({ type: "end", handoffData: '{"reason":"done"}' }));
    });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (http.address());

  const call = new SimulatedCall({ baseUrl: `http://127.0.0.1:${port}` });
  const setup = await call.setup();
  assert.deepEqual(setup.languages, [{ code: "en-US", voice: "Joanna" }]);
  const pending = call.say("bye").catch((error) => error);
  await call.closed;

  assert.deepEqual(call.ended, { by: "server", handoffData: '{"reason":"done"}' });
  assert.match(String(await pending), /ended before the reply was complete/);
  assert.equal(fromSimulator[0].type, "setup");
  assert.equal(fromSimulator[0].callSid, call.callSid);
  assert.equal(fromSimulator[1].lang, "en-US");
});

test("signatures are sent on both requests and match the documented algorithm", async (t) => {
  /** @type {Record<string, string | string[] | undefined>} */
  let webhookHeaders = {};
  /** @type {Record<string, string | string[] | undefined>} */
  let handshakeHeaders = {};
  /** @type {string} */
  let webhookBody = "";
  const http = createServer((request, response) => {
    webhookHeaders = request.headers;
    request.on("data", (chunk) => (webhookBody += chunk));
    request.on("end", () => {
      response.setHeader("content-type", "text/xml");
      response.end(`<Response><Connect><ConversationRelay url="wss://stub.example.com/ws"/></Connect></Response>`);
    });
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (_socket, request) => {
    handshakeHeaders = request.headers;
  });
  t.after(() => {
    wss.close();
    http.close();
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (http.address());

  const call = new SimulatedCall({ baseUrl: `http://127.0.0.1:${port}`, authToken: "secret-token" });
  t.after(() => call.hangup());
  await call.setup();
  await until(() => handshakeHeaders["x-twilio-signature"] !== undefined);

  const fields = Object.fromEntries(new URLSearchParams(webhookBody));
  assert.equal(fields.CallSid, call.callSid);
  assert.equal(
    webhookHeaders["x-twilio-signature"],
    twilioSignature("secret-token", `http://127.0.0.1:${port}/twiml`, fields),
  );
  assert.equal(handshakeHeaders["x-twilio-signature"], twilioSignature("secret-token", "wss://stub.example.com/ws"));
});

test("twilioSignature reproduces the example of Twilio's webhook security documentation", () => {
  // https://www.twilio.com/docs/usage/webhooks/webhooks-security, worked example with AuthToken 12345.
  const url = "https://example.com/myapp.php?foo=1&bar=2";
  const params = {
    To: "+18005551212",
    Digits: "1234",
    From: "+14158675310",
    Caller: "+14158675310",
    CallSid: "CA1234567890ABCDE",
  };
  assert.equal(twilioSignature("12345", url, params), "L/OH5YylLD5NRKLltdqwSvS0BnU=");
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
