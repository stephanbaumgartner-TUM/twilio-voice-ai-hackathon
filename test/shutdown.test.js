// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { fakeClaude } from "./fake-claude.js";

test("after shutdown starts, /twiml refuses new calls and a running call is ended cleanly", async (t) => {
  t.mock.method(console, "log", () => {});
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
  t.mock.method(console, "log", () => {});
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
  t.mock.method(console, "log", () => {});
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
