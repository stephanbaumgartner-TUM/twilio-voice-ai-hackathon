// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { WELCOME_GREETING } from "../src/persona.js";
import { relayTwiml } from "../src/twiml.js";
import { fakeClaude } from "./fake-claude.js";

test("/twiml connects the call to the WebSocket on the host Twilio reached", async (t) => {
  const app = buildApp({ client: fakeClaude([]).client });
  t.after(() => app.close());

  const response = await app.inject({ method: "POST", url: "/twiml", headers: { host: "agent.example.com" } });

  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"]?.toString() ?? "", /text\/xml/);
  assert.match(response.body, /<Connect><ConversationRelay url="wss:\/\/agent\.example\.com\/ws" /);
  assert.ok(response.body.includes(`welcomeGreeting="${WELCOME_GREETING}"`));
});

test("TwiML attribute values are XML-escaped", () => {
  assert.match(relayTwiml(`a"b<c>&d`), /url="wss:\/\/a&quot;b&lt;c&gt;&amp;d\/ws"/);
});

test("a call over the WebSocket: setup, prompt, spoken reply", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const { client, requests } = fakeClaude([{ deltas: ["Hello ", "caller."] }]);
  const app = buildApp({ client });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");

  /** @type {any[]} */
  const received = [];
  const replyEnded = new Promise((resolve) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      received.push(message);
      if (message.last) resolve(undefined);
    });
  });

  socket.send(JSON.stringify({ type: "setup", callSid: "CA123", from: "+15550100", to: "+15550101" }));
  socket.send(JSON.stringify({ type: "prompt", voicePrompt: "still talk", last: false }));
  socket.send("this is not JSON");
  socket.send(JSON.stringify({ type: "prompt", voicePrompt: "Hi there", lang: "en-US", last: true }));
  await replyEnded;

  assert.deepEqual(received, [
    { type: "text", token: "Hello ", last: false },
    { type: "text", token: "caller.", last: false },
    { type: "text", token: "", last: true },
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages, [{ role: "user", content: "Hi there" }]);
});
