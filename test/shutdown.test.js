// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { RESTART_LINE } from "../src/call/session.js";
import { createLimits } from "../src/limits.js";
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
  const drained = app.drain({ graceMs: 10_000 });
  socket.close();
  await drained;
  assert.ok(Date.now() - started < 5_000, "shutdown waited for the full grace period");
});

test("shutdown stays open briefly for a call whose WebSocket is still on its way", async (t) => {
  captureLogs(t);
  const app = buildApp({ client: fakeClaude([]).client });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const drained = app.drain({ graceMs: 10_000 });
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
