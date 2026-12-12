// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { OPENING_LINE } from "../src/characters/customer-dana.js";
import { FIRST_TIME_GREETING as WELCOME_GREETING } from "../src/characters/supervisor.js";
import { createLimits } from "../src/limits.js";
import { relayTwiml } from "../src/twiml.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude, until } from "./fake-claude.js";

test("/twiml connects the call to the WebSocket on the host Twilio reached", async (t) => {
  const app = buildApp({ client: fakeClaude([]).client });
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/twiml",
    headers: { host: "agent.example.com", "content-type": "application/x-www-form-urlencoded" },
    payload: "CallSid=CA0123456789abcdef&From=%2B15555550100",
  });

  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"]?.toString() ?? "", /text\/xml/);
  assert.match(response.body, /<Connect><ConversationRelay url="wss:\/\/agent\.example\.com\/ws" /);
  assert.ok(response.body.includes(`welcomeGreeting="${WELCOME_GREETING.replaceAll("'", "&apos;")}"`));
});

test("TwiML attribute values are XML-escaped", () => {
  assert.match(relayTwiml(`a"b<c>&d`), /url="wss:\/\/a&quot;b&lt;c&gt;&amp;d\/ws"/);
});

test("a call over the WebSocket: setup, prompt, spoken reply", async (t) => {
  captureLogs(t);
  const { client, requests } = fakeClaude([{ deltas: ["Hello ", "caller."] }]);
  const limits = createLimits();
  limits.admit({ callSid: "CA123", from: "+15550100" });
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");

  /** @type {any[]} */
  const received = [];
  let lasts = 0;
  const replyEnded = new Promise((resolve) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      received.push(message);
      // The first utterance is the customer's opening line, the second her reply.
      if (message.last && ++lasts === 2) resolve(undefined);
    });
  });

  socket.send(JSON.stringify({ type: "setup", callSid: "CA123", from: "+15550100", to: "+15550101" }));
  socket.send(JSON.stringify({ type: "prompt", voicePrompt: "still talk", last: false }));
  socket.send("this is not JSON");
  socket.send(JSON.stringify({ type: "prompt", voicePrompt: "Hi there", lang: "en-US", last: true }));
  await replyEnded;

  // Dana starts at mood seven, so she speaks in her heated band (src/voices.js).
  assert.deepEqual(received, [
    { type: "text", token: OPENING_LINE, last: true, lang: "en-NZ" },
    { type: "text", token: "Hello ", last: false, lang: "en-NZ" },
    { type: "text", token: "caller.", last: false },
    { type: "text", token: "", last: true },
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages.at(-1), { role: "user", content: "[mood: 7]\nHi there" });
});

test("logs contain no conversation content and no phone numbers", async (t) => {
  const logged = captureLogs(t, "debug");

  const callerSentence = "ZEBRA-PINEAPPLE-42";
  const modelReply = "MARMOT-CUCUMBER-77";
  const callerNumber = "+15555550142";
  const agentNumber = "+14155550123";
  const { client } = fakeClaude([
    { deltas: [modelReply] },
    // The failure message quotes the caller, as an API error echoing a request might.
    { error: new Error(`request failed for ${callerSentence}`) },
  ]);
  const limits = createLimits();
  limits.admit({ callSid: "CA0123456789abcdef", from: callerNumber });
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");

  // The opening line is the first utterance and counts as a reply here.
  let replies = 0;
  /** @type {() => void} */
  let nextReply = () => {};
  socket.on("message", (data) => {
    if (JSON.parse(data.toString()).last) {
      replies++;
      nextReply();
    }
  });
  /** @param {number} count */
  const repliesReached = (count) =>
    new Promise((resolve) => {
      nextReply = () => replies >= count && resolve(undefined);
      nextReply();
    });

  socket.send(JSON.stringify({ type: "setup", callSid: "CA0123456789abcdef", from: callerNumber, to: agentNumber }));
  socket.send(JSON.stringify({ type: "prompt", voicePrompt: callerSentence, last: true }));
  await repliesReached(2);
  socket.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: modelReply }));
  socket.send(JSON.stringify({ type: "dtmf", digit: "5" }));
  socket.send(
    JSON.stringify({ type: "error", description: `Invalid message received, code: 64107, error: ${modelReply}` }),
  );
  socket.send(JSON.stringify({ type: "prompt", voicePrompt: `${callerSentence} again`, last: true }));
  await repliesReached(3);
  socket.close();
  await once(socket, "close");
  // The server logs the end of the call after it sees the close.
  await until(() => logged.some((line) => line.includes("conversationrelay")) && logged.length > 6);

  const events = parseLogs(logged);
  assert.ok(events.some((e) => e.event === "call_started" && e.callId === "abcdef"));
  assert.ok(events.some((e) => e.event === "error" && e.where === "model_request" && e.error === "Error"));
  assert.ok(events.some((e) => e.event === "error" && e.where === "conversationrelay" && e.code === "64107"));
  const output = logged.join("\n");
  for (const secret of [callerSentence, modelReply, callerNumber, agentNumber, "CA0123456789abcdef"]) {
    assert.ok(!output.includes(secret), `the logs leak ${secret}`);
  }
});

test("a WebSocket message that is not a JSON object is ignored", async (t) => {
  const logged = captureLogs(t);
  const { client } = fakeClaude([{ deltas: ["Still here."] }]);
  const limits = createLimits();
  limits.admit({ callSid: "CA0123456789abcdef", from: "+15550100" });
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");

  /** @type {string[]} */
  const spoken = [];
  let lasts = 0;
  const replied = new Promise((resolve) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      spoken.push(message.token);
      if (message.last && ++lasts === 2) resolve(undefined);
    });
  });

  for (const junk of ["null", "42", '"text"', "not json"]) socket.send(junk);
  socket.send(JSON.stringify({ type: "setup", callSid: "CA0123456789abcdef" }));
  socket.send(JSON.stringify({ type: "prompt", voicePrompt: "Hello?", last: true }));
  await replied;

  assert.equal(spoken.join(""), `${OPENING_LINE}Still here.`);
  assert.equal(parseLogs(logged).filter((e) => e.event === "message_ignored").length, 4);
});
