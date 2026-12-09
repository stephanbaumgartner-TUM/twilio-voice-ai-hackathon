// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { buildApp, MAX_WS_MESSAGE_BYTES } from "../src/app.js";
import { CALL_LIMIT_LINE } from "../src/characters/supervisor.js";
import { createLimits } from "../src/limits.js";
import { MAX_PROMPT_CHARS, cutPrompt } from "../src/relay.js";
import { loadConfig } from "../src/settings.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude, until } from "./fake-claude.js";

const SID = "CA0123456789abcdef";
/** Its own SID, so a late line of an earlier test cannot be mistaken for this call. */
const CAP_SID = "CA0123456789capcap";

/**
 * An app with one admitted call, a scripted model and a WebSocket that stays open.
 *
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {Record<string, unknown>} [session]
 * @param {{ admit?: boolean, sid?: string }} [options]
 */
async function start(t, script, session = {}, { admit = true, sid = SID } = {}) {
  const logged = captureLogs(t);
  const { client, requests } = fakeClaude(script);
  const limits = createLimits();
  if (admit) limits.admit({ callSid: sid, from: "+15555550142" });
  const app = buildApp({ client, limits, session: { closingDelayMs: () => 0, silenceMs: 0, ...session }, rejectionLog: { intervalMs: 0 } });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  /** @type {any[]} */
  const received = [];
  socket.on("message", (data) => received.push(JSON.parse(data.toString())));
  /** @type {Promise<number>} */
  const closed = new Promise((resolve) => socket.on("close", (code) => resolve(code)));
  await once(socket, "open");
  /** @param {Record<string, unknown>} message */
  const send = (message) => socket.send(JSON.stringify(message));
  return { socket, received, closed, send, requests, logged, limits };
}

test("a socket that never sends setup is closed with 1008 and logged without content", async (t) => {
  const { closed, requests, logged, received } = await start(t, [], { setupTimeoutMs: 50 });
  assert.equal(await closed, 1008);
  assert.deepEqual(received, []);
  assert.equal(requests.length, 0);
  const rejected = parseLogs(logged).filter((line) => line.event === "call_rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason, "no_setup");
  assert.ok(!logged.some((line) => line.includes("call_started")));
});

test("a socket that sends setup in time is not closed by the setup timer", async (t) => {
  const { socket, send, received } = await start(t, [], { setupTimeoutMs: 80 });
  send({ type: "setup", callSid: SID, from: "+15555550142" });
  await until(() => received.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(socket.readyState, WebSocket.OPEN);
});

test("an oversized message closes the socket with 1009 and starts no session and no model request", async (t) => {
  const { socket, closed, requests, logged, limits } = await start(t, []);
  const padded = JSON.stringify({ type: "setup", callSid: SID, from: "+15555550142", padding: "x".repeat(MAX_WS_MESSAGE_BYTES) });
  assert.ok(padded.length > MAX_WS_MESSAGE_BYTES);
  socket.send(padded);
  assert.equal(await closed, 1009);
  assert.equal(requests.length, 0);
  assert.ok(!logged.some((line) => line.includes("call_started")));
  assert.equal(limits.running, 1, "the admitted call never connected");
});

test("a message of exactly the limit is still accepted", async (t) => {
  const { socket, send, received } = await start(t, []);
  const base = JSON.stringify({ type: "dtmf", digit: "5", pad: "" });
  send({ type: "dtmf", digit: "5", pad: "x".repeat(MAX_WS_MESSAGE_BYTES - base.length) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(socket.readyState, WebSocket.OPEN);
  assert.deepEqual(received, []);
});

test("a long prompt is cut before it reaches the model", async (t) => {
  const { send, requests, received } = await start(t, [{ deltas: ["Fine."] }]);
  send({ type: "setup", callSid: SID, from: "+15555550142" });
  send({ type: "prompt", voicePrompt: "a".repeat(5000), last: true });
  await until(() => requests.length === 1 && received.filter((m) => m.last).length >= 2);
  const content = requests[0].messages.at(-1).content;
  assert.equal(content.replace(/^\[mood: \d+\]\n/, ""), "a".repeat(MAX_PROMPT_CHARS));
});

test("cutPrompt keeps short text and never leaves half an emoji", () => {
  assert.equal(cutPrompt("hello"), "hello");
  const cut = cutPrompt(`${"a".repeat(MAX_PROMPT_CHARS - 1)}😀 more`);
  assert.equal(cut, "a".repeat(MAX_PROMPT_CHARS - 1));
});

test("at the model request cap the call speaks one fixed line, ends once and makes no further request", async (t) => {
  // The first request never finishes: the second prompt aborts it, and the aborted request still counts.
  const never = new Promise(() => {});
  const { socket, send, received, requests, logged, limits, closed } = await start(
    t,
    [{ gate: /** @type {Promise<void>} */ (never) }, { deltas: ["Go on."] }],
    { maxModelRequests: 2 },
    { sid: CAP_SID },
  );
  send({ type: "setup", callSid: CAP_SID, from: "+15555550142" });
  send({ type: "prompt", voicePrompt: "first words", last: true });
  await until(() => requests.length === 1);
  send({ type: "prompt", voicePrompt: "second words", last: true });
  await until(() => requests.length === 2);
  send({ type: "prompt", voicePrompt: "third words", last: true });

  await closed;
  assert.equal(requests.length, 2, "no request beyond the cap");
  const texts = received.filter((m) => m.type === "text").map((m) => m.token);
  assert.ok(texts.includes(CALL_LIMIT_LINE));
  assert.equal(texts.filter((token) => token === CALL_LIMIT_LINE).length, 1);
  assert.equal(received.filter((m) => m.type === "end").length, 1);
  assert.equal(received.at(-1).type, "end");
  assert.ok(received.findIndex((m) => m.token === CALL_LIMIT_LINE) < received.findIndex((m) => m.type === "end"));
  await until(() => limits.running === 0);
  assert.equal(socket.readyState, WebSocket.CLOSED);

  const events = parseLogs(logged);
  const limitLines = events.filter((line) => line.event === "call_limit");
  assert.equal(limitLines.length, 1);
  assert.equal(limitLines[0].limit, "model_requests");
  assert.equal(limitLines[0].callId, "capcap");
  assert.equal(events.filter((line) => line.event === "call_ended" && line.callId === "capcap").length, 1);
  const output = logged.join("\n");
  for (const secret of ["first words", "second words", "third words", "+15555550142", CAP_SID]) {
    assert.ok(!output.includes(secret), `the logs leak ${secret}`);
  }
});

test("MAX_MODEL_REQUESTS_PER_CALL is read like the other limits", () => {
  assert.equal(loadConfig({}).limits.maxModelRequestsPerCall, 40);
  assert.equal(loadConfig({ MAX_MODEL_REQUESTS_PER_CALL: "12" }).limits.maxModelRequestsPerCall, 12);
  for (const bad of ["", "0", "-3", "many"]) {
    assert.equal(loadConfig({ MAX_MODEL_REQUESTS_PER_CALL: bad }).limits.maxModelRequestsPerCall, 40);
  }
});
