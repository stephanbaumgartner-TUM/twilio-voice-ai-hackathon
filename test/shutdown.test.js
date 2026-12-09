// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { SHUTDOWN_FAREWELL_MS, SHUTDOWN_GRACE_MS, SHUTDOWN_SERVER_CLOSE_MS, buildApp } from "../src/app.js";
import { RESTART_LINE, estimateSpeechMs } from "../src/call/session.js";
import { createLimits } from "../src/limits.js";
import { DEFAULT_TIMEOUT_MS as DATABASE_CLOSE_MS } from "../src/memory/db.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { fakeClaude } from "./fake-claude.js";
import { captureLogs } from "./capture-logs.js";

test("after shutdown starts, /twiml refuses new calls and a running call is ended cleanly", async (t) => {
  captureLogs(t);
  const app = buildApp({ client: fakeClaude([]).client });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  /** @type {any[]} */
  const received = [];
  socket.on("message", (data) => received.push(JSON.parse(data.toString())));
  const closed = once(socket, "close");

  const drained = app.drain({ graceMs: 200 });

  const refused = await fetch(`${address}/twiml`, { method: "POST" });
  assert.equal(refused.status, 503);
  assert.equal(socket.readyState, WebSocket.OPEN, "a running call gets the grace period");

  const [code] = await closed;
  await drained;
  assert.deepEqual(received, [{ type: "end" }]);
  assert.equal(code, 1001);
});

test("shutdown waits only a short window, not the full grace period, once every call has hung up", async (t) => {
  captureLogs(t);
  const app = buildApp({ client: fakeClaude([]).client });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  await once(socket, "open");

  const started = Date.now();
  const drained = app.drain({ graceMs: 10_000, minimumOpenMs: 800 });
  socket.close();
  await drained;
  assert.ok(Date.now() - started < 5_000, "shutdown waited for the full grace period");
});

test("shutdown stays open briefly for a call whose WebSocket is still on its way", async (t) => {
  captureLogs(t);
  const app = buildApp({ client: fakeClaude([]).client });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const drained = app.drain({ graceMs: 10_000, minimumOpenMs: 800 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  socket.close();
  await drained;
});

test("a call that is running when shutdown starts hears a spoken sentence, then `end`, instead of a dead line", async (t) => {
  captureLogs(t);
  const limits = createLimits();
  const app = buildApp({ client: fakeClaude([]).client, limits, session: { closingDelayMs: () => 0, silenceMs: 0 } });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const call = new SimulatedCall({ baseUrl });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted(); // the customer's opening line
  assert.equal(limits.running, 1);

  const drained = app.drain({ graceMs: 100 });
  const farewell = await call.nextUnprompted();
  await call.closed;
  await drained;

  assert.deepEqual([farewell.lang, farewell.text], ["en-GB", RESTART_LINE], "the supervisor says why the call ends");
  assert.deepEqual(call.ended, { by: "server" }, "the call is handed back with `end`, not cut off");
  const types = call.received.map((message) => message.type);
  assert.deepEqual(types.slice(-2), ["text", "end"], "the sentence comes before `end`");
  assert.deepEqual(call.protocolErrors, []);
  assert.equal(limits.running, 0);
});

test("the whole shutdown fits into the thirty seconds a host gives, with the real playback time of the sentence", () => {
  // docs/deploy.md asks for 30 seconds before a forced kill (Render's default, RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30).
  // The waiting loops can overshoot by one step each (100 ms and 50 ms); src/server.js closes the database afterwards.
  const worstCaseMs = SHUTDOWN_GRACE_MS + 100 + SHUTDOWN_FAREWELL_MS + 50 + SHUTDOWN_SERVER_CLOSE_MS + DATABASE_CLOSE_MS;
  assert.ok(worstCaseMs <= 27_000, `shutdown can take ${worstCaseMs} ms, which leaves less than three seconds of the thirty`);
  assert.ok(SHUTDOWN_FAREWELL_MS >= estimateSpeechMs(RESTART_LINE) + 1_000, "the sentence is cut off before it was played");
  assert.ok(SHUTDOWN_GRACE_MS >= 15_000, "running calls get a real chance to finish on their own");
});

test("a call whose farewell is not over when the time is up still gets `end` before the socket closes", async (t) => {
  captureLogs(t);
  const limits = createLimits();
  // The sentence would play for a minute; shutdown waits 100 ms for it.
  const app = buildApp({ client: fakeClaude([]).client, limits, session: { closingDelayMs: () => 60_000, silenceMs: 0 } });
  t.after(() => app.close());
  const call = new SimulatedCall({ baseUrl: await app.listen({ port: 0, host: "127.0.0.1" }) });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted();

  const started = Date.now();
  const drained = app.drain({ graceMs: 100, farewellMs: 100 });
  await call.closed;
  await drained;

  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(call.ended, { by: "server" }, "handed back with `end`, not cut off");
  assert.deepEqual(call.received.filter((message) => message.type === "end").length, 1, "exactly one `end`");
  // The server notices the closed socket a moment after the caller's side does.
  for (let waited = 0; limits.running > 0 && waited < 3_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(limits.running, 0, "the slot is free again");
});

test("a call that connects while the others hear their farewell gets `end` as well", async (t) => {
  captureLogs(t);
  const limits = createLimits();
  // The farewell plays for 1.5 seconds, long enough for the late socket to arrive on a slow machine.
  const app = buildApp({ client: fakeClaude([]).client, limits, session: { closingDelayMs: () => 1_500, silenceMs: 0 } });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const first = new SimulatedCall({ baseUrl });
  t.after(() => first.hangup());
  await first.setup();
  await first.nextUnprompted();

  // The late call was answered by /twiml before shutdown began; its socket arrives during the farewell.
  const late = new SimulatedCall({ baseUrl });
  t.after(() => late.hangup());
  const drained = app.drain({ graceMs: 100, farewellMs: 5_000 });
  await first.nextUnprompted(); // the farewell has started
  /** @type {any[]} */
  const lateReceived = [];
  const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  socket.on("message", (data) => lateReceived.push(JSON.parse(data.toString())));
  const lateClosed = once(socket, "close");
  await once(socket, "open");

  const [code] = await lateClosed;
  await drained;
  assert.deepEqual(lateReceived, [{ type: "end" }]);
  assert.equal(code, 1001);
  assert.deepEqual(first.ended, { by: "server" });
});

test("a Twilio that is slow to close the socket after `end` does not get a second `end`", async (t) => {
  captureLogs(t);
  const app = buildApp({ client: fakeClaude([]).client, session: { closingDelayMs: () => 50, silenceMs: 0 } });
  t.after(() => app.close());
  // The farewell and its `end` are through after 50 ms; this Twilio closes the socket 600 ms later, after shutdown gave up waiting.
  const call = new SimulatedCall({ baseUrl: await app.listen({ port: 0, host: "127.0.0.1" }), closeDelayMs: 600 });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted();

  const drained = app.drain({ graceMs: 100, farewellMs: 300 });
  await call.closed;
  await drained;

  assert.deepEqual(call.ended, { by: "server" });
  assert.deepEqual(call.received.map((message) => message.type).slice(-2), ["text", "end"], "one sentence, one `end`");
  assert.equal(call.received.filter((message) => message.type === "end").length, 1);
  assert.deepEqual(call.protocolErrors, []);
});
