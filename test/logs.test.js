// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { SimulatedCall } from "../sim/simulated-call.js";
import { buildApp } from "../src/app.js";
import { logError, logEvent } from "../src/log.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude, until } from "./fake-claude.js";

const CALLER_TEXT = "ZEBRA-PINEAPPLE-42";
const CHARACTER_TEXT = "MARMOT-CUCUMBER-77";
const PHONE = "+15555550142";
const OTHER_PHONE = "+14155550123";

test("a simulated call logs structured events and never the words or the numbers", async (t) => {
  const logged = captureLogs(t, "debug");
  const { client } = fakeClaude([
    { deltas: ["[signals: none]\n", CHARACTER_TEXT] },
    // The failure message quotes the caller, as an API error that echoes a request might.
    { error: Object.assign(new Error(`request failed for ${CALLER_TEXT} ${PHONE}`), { status: 529 }) },
  ]);
  const app = buildApp({ client });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

  const call = new SimulatedCall({ baseUrl, from: PHONE, to: OTHER_PHONE });
  t.after(() => call.hangup());
  const setup = await call.setup();
  assert.ok(setup.relay);
  await call.nextUnprompted();
  const first = await call.say(CALLER_TEXT);
  assert.ok(first.text.includes(CHARACTER_TEXT));
  await call.say(`${CALLER_TEXT} again`);
  call.interrupt(CHARACTER_TEXT);
  call.dtmf("5");
  await call.hangup();
  await until(() => logged.some((line) => line.includes('"call_ended"')));

  // Every line is one JSON object.
  const events = parseLogs(logged);
  for (const event of events) {
    assert.equal(typeof event.event, "string");
    assert.equal(typeof event.level, "string");
    assert.equal(typeof event.time, "string");
  }
  const names = events.map((e) => e.event);
  for (const name of ["call_started", "turn_completed", "call_ended", "error"]) {
    assert.ok(names.includes(name), `no ${name} line`);
  }

  const output = logged.join("\n");
  for (const secret of [CALLER_TEXT, CHARACTER_TEXT, PHONE, OTHER_PHONE, "15555550142", call.callSid, "5550142"]) {
    assert.ok(!output.includes(secret), `the logs leak ${secret}`);
  }

  const started = events.find((e) => e.event === "call_started");
  assert.equal(started?.callId, call.callSid.slice(-6));
  assert.match(started?.caller, /^[0-9a-f]{12}$/);

  const turn = events.find((e) => e.event === "turn_completed");
  assert.equal(turn?.phase, "customer");
  assert.ok(Number.isFinite(turn?.latencyMs) && turn?.latencyMs >= 0);
  assert.deepEqual([turn?.inputTokens, turn?.outputTokens], [10, 5]);

  const failure = events.find((e) => e.event === "error" && e.where === "model_request");
  assert.equal(failure?.error, "Error, status 529");

  const end = events.find((e) => e.event === "call_ended");
  assert.equal(end?.callId, started?.callId);
  assert.equal(end?.outcome, "hung_up");
  assert.ok(end?.p50Ms >= 0 && end?.p95Ms >= end?.p50Ms, "call_ended has p50 and p95");
  assert.ok(end?.latencySamples >= 1);
  assert.equal(end?.minutes, 1);
});

test("fields that are not on the list, and values that are not plain, are dropped", (t) => {
  const logged = captureLogs(t);
  logEvent("test", /** @type {any} */ ({ callId: "abc123", transcript: "hello", reason: { nested: PHONE } }));
  logError("test", new Error(`says ${CALLER_TEXT}`));
  const [plain, failure] = parseLogs(logged);
  assert.equal(plain.callId, "abc123");
  assert.ok(!("transcript" in plain) && !("reason" in plain));
  assert.equal(failure.error, "Error");
  assert.ok(!logged.join("\n").includes(CALLER_TEXT));
});

test("/health answers status and uptime and nothing else", async (t) => {
  captureLogs(t);
  const app = buildApp({ client: fakeClaude([]).client });
  t.after(() => app.close());
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.deepEqual(Object.keys(body).sort(), ["status", "uptimeSeconds"]);
  assert.equal(body.status, "ok");
  assert.ok(Number.isInteger(body.uptimeSeconds) && body.uptimeSeconds >= 0);
});
