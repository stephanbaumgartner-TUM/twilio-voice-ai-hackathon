// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { CallSession } from "../src/call/session.js";
import * as dana from "../src/characters/customer-dana.js";
import * as supervisor from "../src/characters/supervisor.js";
import { createLimits } from "../src/limits.js";
import { callerKey } from "../src/log.js";
import { fakeClaude } from "./fake-claude.js";

const CALLER = "+15555550142";
const OTHER = "+15555550143";
const TEAM = "+15555550100";

/** Small limits that tests can override. @param {Partial<typeof import("../src/config.js").config.limits>} [overrides] */
const smallLimits = (overrides = {}) => ({
  // A call cut off at 180 seconds is billed as four minutes: admission reserves four per call.
  maxCallSeconds: 180,
  closingLeadSeconds: 15,
  maxConcurrentCalls: 2,
  maxCallsPerCallerPerDay: 2,
  maxCallMinutesPerDay: 1000,
  totalCallMinutesBudget: 1000,
  ...overrides,
});

/**
 * An app with a fake clock and captured logs.
 *
 * @param {import("node:test").TestContext} t
 * @param {Partial<typeof import("../src/config.js").config.limits>} [overrides]
 */
function setup(t, overrides) {
  /** @type {string[]} */
  const logged = [];
  const capture = (/** @type {unknown[]} */ ...args) => void logged.push(args.map(String).join(" "));
  for (const method of /** @type {const} */ (["log", "warn", "error"])) t.mock.method(console, method, capture);
  const clock = { time: Date.UTC(2027, 0, 10, 12, 0, 0) };
  const limits = createLimits({
    limits: smallLimits(overrides),
    now: () => clock.time,
    teamNumbers: [TEAM],
    callerKey: (number) => callerKey(number, "test-secret"),
  });
  const app = buildApp({ client: fakeClaude([]).client, limits });
  t.after(() => app.close());
  /** @param {string} sid @param {string} [from] */
  const call = async (sid, from = CALLER) => {
    const body = new URLSearchParams({ CallSid: sid, ...(from && { From: from }) }).toString();
    const response = await app.inject({
      method: "POST",
      url: "/twiml",
      headers: { "content-type": "application/x-www-form-urlencoded", host: "agent.example.com" },
      payload: body,
    });
    return response.body;
  };
  return { limits, clock, call, logged, hangup: (/** @type {string} */ sid) => limits.end(sid) };
}

/** @param {string} xml */
const admitted = (xml) => xml.includes("<ConversationRelay");
const REJECT = '<Reject reason="busy"/>';

/** @param {string} xml */
function assertSpoken(xml) {
  assert.ok(!xml.includes("<ConversationRelay"));
  assert.match(xml, /^<\?xml[^>]*\?><Response><Say>[^<]+<\/Say><Hangup\/><\/Response>$/);
  assert.ok(!xml.includes("voice="), "<Say> uses the default voice");
}

/** @param {string} xml */
function assertRejected(xml) {
  assert.ok(!xml.includes("<ConversationRelay"));
  assert.ok(xml.includes(REJECT));
  assert.ok(!xml.includes("<Say"));
}

test("concurrent calls: the third call is rejected until one has ended", async (t) => {
  const { call, hangup } = setup(t);
  assert.ok(admitted(await call("CA000001", "+15555550001")));
  assert.ok(admitted(await call("CA000002", "+15555550002")));
  assertRejected(await call("CA000003", "+15555550003"));
  hangup("CA000001");
  assert.ok(admitted(await call("CA000004", "+15555550004")));
});

test("a call whose WebSocket never connects gives its slot back after a minute", async (t) => {
  /** @type {(() => void)[]} */
  const timers = [];
  t.mock.method(console, "log", () => {});
  const limits = createLimits({
    limits: smallLimits({ maxConcurrentCalls: 1 }),
    setTimer: /** @type {any} */ ((/** @type {() => void} */ fn) => (timers.push(fn), { unref() {} })),
    clearTimer: () => {},
  });
  assert.equal(limits.admit({ callSid: "CA1", from: CALLER }).action, "allow");
  assert.equal(limits.admit({ callSid: "CA2", from: OTHER }).action, "reject");
  timers[0]?.();
  assert.equal(limits.running, 0);
  assert.equal(limits.admit({ callSid: "CA2", from: OTHER }).action, "allow");
});

test("calls per caller and day: first refusal is spoken, later ones are rejected, the next day works", async (t) => {
  const { call, clock, hangup } = setup(t);
  for (const sid of ["CA1", "CA2"]) {
    assert.ok(admitted(await call(sid)));
    hangup(sid);
  }
  assertSpoken(await call("CA3"));
  assertRejected(await call("CA4"));
  assertRejected(await call("CA5"));
  // Somebody else is not affected.
  assert.ok(admitted(await call("CA6", OTHER)));
  hangup("CA6");
  clock.time += 24 * 60 * 60 * 1000;
  assert.ok(admitted(await call("CA7")));
});

test("callers without a number share one counter", async (t) => {
  const { call, hangup } = setup(t);
  for (const sid of ["CA1", "CA2"]) {
    assert.ok(admitted(await call(sid, "")));
    hangup(sid);
  }
  assertSpoken(await call("CA3", ""));
  assertRejected(await call("CA4", ""));
});

test("the team's test numbers are exempt from the per-caller limit, not from the other limits", async (t) => {
  const { call, hangup } = setup(t, { maxConcurrentCalls: 1, maxCallMinutesPerDay: 8 });
  for (let i = 0; i < 3; i++) {
    assert.ok(admitted(await call(`CAT${i}`, TEAM)), `team call ${i}`);
    hangup(`CAT${i}`);
  }
  // Concurrency still applies.
  assert.ok(admitted(await call("CAU", TEAM)));
  assertRejected(await call("CAV", TEAM));
  hangup("CAU");
  // So does the daily budget: 4 calls of one minute each used 4 of 8, and the next one needs room for four more.
  assert.ok(admitted(await call("CAW", TEAM)));
  hangup("CAW");
  assertSpoken(await call("CAX", TEAM));
});

test("minutes per day: calls are billed per started minute and the day's budget cannot be overshot", async (t) => {
  const { call, clock, hangup, limits, logged } = setup(t, { maxCallMinutesPerDay: 10, maxCallsPerCallerPerDay: 100 });
  // A call of 61 seconds is two billed minutes. Room is needed for a full call of four minutes.
  assert.ok(admitted(await call("CA1", "+15555550001")));
  clock.time += 61_000;
  hangup("CA1");
  assert.match(logged.join("\n"), /"event":"call_end".*"minutesToday":2/);
  assert.ok(admitted(await call("CA2", "+15555550002")));
  clock.time += 3 * 60_000;
  hangup("CA2");
  // 5 used, a full call needs 4: 9 <= 10.
  assert.ok(admitted(await call("CA3", "+15555550003")));
  clock.time += 60_000;
  hangup("CA3");
  // 6 used, 6 + 4 = 10 still fits; 7 + 4 does not.
  assert.ok(admitted(await call("CA4", "+15555550004")));
  hangup("CA4");
  assertSpoken(await call("CA5", "+15555550005"));
  assertRejected(await call("CA6", "+15555550005"));
  assert.equal(limits.running, 0);
  // The spoken refusal cost one minute.
  assert.match(logged.join("\n"), /"limit":"call_minutes_per_day","action":"say".*"minutesToday":8/);
});

test("running calls reserve their full length against the daily budget", async (t) => {
  const { call } = setup(t, { maxCallMinutesPerDay: 6, maxCallsPerCallerPerDay: 100 });
  assert.ok(admitted(await call("CA1", "+15555550001")));
  // 0 used, one running call reserves 4, the new one needs 4 more: 8 > 6.
  assertSpoken(await call("CA2", "+15555550002"));
});

test("when a budget has no minute left, even a first refusal is rejected unbilled", async (t) => {
  const { call, clock, hangup, logged } = setup(t, { totalCallMinutesBudget: 4, maxCallsPerCallerPerDay: 100 });
  assert.ok(admitted(await call("CA1", "+15555550001")));
  clock.time += 4 * 60_000;
  hangup("CA1");
  // 4 of 4 minutes used: a spoken refusal would cost a fifth.
  for (let i = 0; i < 3; i++) assertRejected(await call(`CB${i}`, `+1555555002${i}`));
  assert.match(logged.join("\n"), /"limit":"total_call_minutes","action":"reject".*"minutesTotal":4/);
});

test("total budget: refuses when exhausted, and 0 switches it off", async (t) => {
  const { call, hangup, logged } = setup(t, { totalCallMinutesBudget: 4, maxCallsPerCallerPerDay: 100 });
  assert.ok(admitted(await call("CA1", "+15555550001")));
  hangup("CA1");
  assertSpoken(await call("CA2", "+15555550002"));
  assertRejected(await call("CA3", "+15555550002"));
  assert.match(logged.join("\n"), /"limit":"total_call_minutes"/);

  const off = setup(t, { totalCallMinutesBudget: 0, maxCallsPerCallerPerDay: 100 });
  for (let i = 0; i < 20; i++) {
    assert.ok(admitted(await off.call(`CB${i}`, "+15555550009")));
    off.hangup(`CB${i}`);
  }
});

test("every limit hit and every call end is logged, without a phone number", async (t) => {
  const { call, hangup, logged } = setup(t, { maxConcurrentCalls: 1, maxCallsPerCallerPerDay: 1 });
  assert.ok(admitted(await call("CA0123456789", CALLER)));
  assertRejected(await call("CA9876543210", OTHER));
  hangup("CA0123456789");
  assertSpoken(await call("CA1111111111", CALLER));
  assertRejected(await call("CA2222222222", CALLER));

  const events = logged.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  assert.deepEqual(
    events.filter((e) => e.event === "limit_hit").map((e) => [e.limit, e.action]),
    [
      ["concurrent_calls", "reject"],
      ["calls_per_caller_per_day", "say"],
      ["calls_per_caller_per_day", "reject"],
    ],
  );
  const end = events.find((e) => e.event === "call_end");
  assert.equal(end.callId, "456789");
  assert.equal(end.caller, callerKey(CALLER, "test-secret"));
  assert.equal(end.minutes, 1);
  assert.equal(end.minutesTotal, 1);
  const output = logged.join("\n");
  for (const secret of [CALLER, OTHER, "CA0123456789", "15555550142"]) {
    assert.ok(!output.includes(secret), `the logs leak ${secret}`);
  }
});

test("callerKey is a keyed hash of twelve hex characters and anonymous without a number", () => {
  assert.match(callerKey(CALLER, "secret"), /^[0-9a-f]{12}$/);
  assert.equal(callerKey(CALLER, "secret"), callerKey(CALLER, "secret"));
  assert.notEqual(callerKey(CALLER, "secret"), callerKey(CALLER, "other"));
  assert.notEqual(callerKey(CALLER, "secret"), callerKey(OTHER, "secret"));
  assert.equal(callerKey("", "secret"), "anonymous");
  assert.equal(callerKey(undefined, "secret"), "anonymous");
});

/** A manual clock for timers: nothing runs until `advance`. */
function fakeTimers() {
  let time = 0;
  let nextId = 1;
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const pending = new Map();
  return {
    setTimeout: /** @type {any} */ ((/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const id = nextId++;
      pending.set(id, { at: time + ms, fn });
      return id;
    }),
    clearTimeout: /** @type {any} */ ((/** @type {number} */ id) => void pending.delete(id)),
    /** @param {number} ms */
    advance(ms) {
      time += ms;
      for (const [id, timer] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at <= time && pending.delete(id)) timer.fn();
      }
    },
    get pending() {
      return pending.size;
    },
  };
}

test("max duration: the supervisor says a fixed closing line, a running reply is aborted, then end", async (t) => {
  t.mock.method(console, "log", () => {});
  const timers = fakeTimers();
  /** @type {Record<string, any>[]} */
  const sent = [];
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { client, requests } = fakeClaude([{ deltas: ["Still talking"], gate: /** @type {Promise<void>} */ (gate) }]);
  let hungUp = 0;
  const session = new CallSession({
    client,
    send: (message) => sent.push(message),
    maxCallMs: 240_000,
    closingLeadMs: 15_000,
    closingDelayMs: () => 5_000,
    timers,
    hangUp: () => hungUp++,
  });
  session.start();
  void session.onPrompt("Hello?");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 1);

  timers.advance(224_999);
  assert.ok(!sent.some((m) => m.token === supervisor.OUT_OF_TIME_LINE));
  timers.advance(1);
  const line = sent.find((m) => m.token === supervisor.OUT_OF_TIME_LINE);
  assert.deepEqual(line, { type: "text", token: supervisor.OUT_OF_TIME_LINE, last: true, lang: supervisor.VOICE.language });
  assert.ok(!sent.some((m) => m.type === "end"));
  assert.equal(sent[0].token, dana.OPENING_LINE);

  timers.advance(5_000);
  assert.equal(sent.at(-1)?.type, "end");
  // The hard limit still closes the socket, but does not send a second `end`.
  assert.equal(hungUp, 0);
  timers.advance(240_000);
  assert.equal(sent.filter((m) => m.type === "end").length, 1);
  assert.equal(hungUp, 1);
  release();
  assert.equal(requests.length, 1, "no model call for the closing line");
  session.close();
});

test("max duration: the hard limit ends the call even if the closing never finishes", async (t) => {
  t.mock.method(console, "log", () => {});
  const timers = fakeTimers();
  /** @type {Record<string, any>[]} */
  const sent = [];
  let hungUp = 0;
  const session = new CallSession({
    client: fakeClaude([]).client,
    send: (message) => sent.push(message),
    maxCallMs: 240_000,
    closingDelayMs: () => 999_999,
    timers,
    hangUp: () => hungUp++,
  });
  session.start();
  timers.advance(240_000);
  assert.equal(sent.at(-1)?.type, "end");
  assert.equal(hungUp, 1);
  assert.equal(session.phase, "ended");
});

test("closing the session clears the duration timers", () => {
  const timers = fakeTimers();
  const session = new CallSession({ client: fakeClaude([]).client, send: () => {}, maxCallMs: 240_000, timers });
  session.start();
  assert.equal(timers.pending, 2);
  session.close();
  assert.equal(timers.pending, 0);
});

test("over a real WebSocket the call is ended at the maximum duration and its slot is freed", async (t) => {
  /** @type {string[]} */
  const logged = [];
  for (const method of /** @type {const} */ (["log", "warn"])) {
    t.mock.method(console, method, (/** @type {unknown[]} */ ...args) => void logged.push(args.join(" ")));
  }
  const limits = createLimits({ limits: smallLimits({ maxCallSeconds: 0.4, closingLeadSeconds: 0.2 }) });
  const app = buildApp({ client: fakeClaude([]).client, limits, session: { closingDelayMs: () => 50 } });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  assert.equal(limits.admit({ callSid: "CAWS0001", from: CALLER }).action, "allow");

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  /** @type {any[]} */
  const received = [];
  socket.on("message", (data) => received.push(JSON.parse(data.toString())));
  const closed = once(socket, "close");
  socket.send(JSON.stringify({ type: "setup", callSid: "CAWS0001", from: CALLER, to: "+14155550123" }));
  await closed;

  assert.ok(received.some((m) => m.token === supervisor.OUT_OF_TIME_LINE));
  assert.equal(received.at(-1).type, "end");
  for (let waited = 0; limits.running > 0 && waited < 1000; waited += 10) await new Promise((r) => setTimeout(r, 10));
  assert.equal(limits.running, 0);
  assert.ok(logged.some((line) => line.includes('"event":"call_end"')));
  assert.ok(!logged.join("\n").includes(CALLER));
});

test("an admitted call whose WebSocket never connects frees its slot and is charged in full", (t) => {
  /** @type {string[]} */
  const logged = [];
  t.mock.method(console, "log", (/** @type {unknown} */ line) => void logged.push(String(line)));
  /** @type {(() => void) | null} */
  let fire = null;
  const limits = createLimits({
    limits: smallLimits({ maxConcurrentCalls: 1 }),
    teamNumbers: [],
    callerKey: (number) => callerKey(number, "test-secret"),
    setTimer: /** @type {typeof setTimeout} */ (/** @type {unknown} */ ((/** @type {() => void} */ callback) => ((fire = callback), {}))),
    clearTimer: () => {},
  });
  assert.equal(limits.admit({ callSid: "CA1", from: CALLER }).action, "allow");
  assert.equal(limits.admit({ callSid: "CA2", from: OTHER }).action, "reject");
  assert.ok(fire);
  /** @type {() => void} */ (fire)();
  assert.equal(limits.running, 0);
  assert.match(logged.join("\n"), /"event":"call_end".*"minutes":4/);
  assert.equal(limits.admit({ callSid: "CA3", from: OTHER }).action, "allow");
});
