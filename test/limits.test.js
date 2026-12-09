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
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude, until } from "./fake-claude.js";
import { SimulatedCall } from "../sim/simulated-call.js";

const CALLER = "+15555550142";
const OTHER = "+15555550143";
const TEAM = "+15555550100";

/** Small limits that tests can override. @param {Partial<typeof import("../src/config.js").config.limits>} [overrides] */
const smallLimits = (overrides = {}) => ({
  // A call cut off at 180 seconds is billed as four minutes: admission reserves four per call.
  maxCallSeconds: 180,
  closingLeadSeconds: 15,
  maxModelRequestsPerCall: 40,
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
  const logged = captureLogs(t);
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
  captureLogs(t);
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
  assert.match(logged.join("\n"), /"event":"call_ended".*"minutesToday":2/);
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

  const events = parseLogs(logged);
  assert.deepEqual(
    events.filter((e) => e.event === "limit_hit").map((e) => [e.limit, e.action]),
    [
      ["concurrent_calls", "reject"],
      ["calls_per_caller_per_day", "say"],
      ["calls_per_caller_per_day", "reject"],
    ],
  );
  const end = events.find((e) => e.event === "call_ended");
  assert.ok(end);
  assert.equal(end.callId, "456789");
  assert.equal(end.caller, callerKey(CALLER, "test-secret"));
  assert.equal(end.minutes, 1);
  assert.equal(end.minutesTotal, 1);
  assert.equal(end.outcome, "never_connected");
  assert.equal(end.durationSeconds, 0);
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
  captureLogs(t);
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
  captureLogs(t);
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
  // The two duration timers, the customer's time budget and the silence timer that starts after her opening line.
  assert.equal(timers.pending, 4);
  session.close();
  assert.equal(timers.pending, 0);
});

test("over a real WebSocket the call is ended at the maximum duration and its slot is freed", async (t) => {
  const logged = captureLogs(t);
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
  assert.ok(logged.some((line) => line.includes('"event":"call_ended"')));
  assert.ok(!logged.join("\n").includes(CALLER));
});

test("an admitted call whose WebSocket never connects frees its slot and is charged in full", (t) => {
  const logged = captureLogs(t);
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
  assert.match(logged.join("\n"), /"event":"call_ended".*"minutes":4/);
  assert.equal(limits.admit({ callSid: "CA3", from: OTHER }).action, "allow");
});

// Which calls may open a session over /ws (LEG-50): only those /twiml admitted, each one once.

/**
 * @param {import("node:test").TestContext} t
 * @param {string} address
 */
async function openSocket(t, address) {
  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  /** @type {any[]} */
  const received = [];
  socket.on("message", (data) => received.push(JSON.parse(data.toString())));
  // A socket that is not closed in time fails the test instead of hanging it.
  const closed = new Promise((resolve, reject) => {
    socket.on("close", (code) => resolve(code));
    setTimeout(() => reject(new Error("the socket was not closed")), 3_000).unref();
  });
  closed.catch(() => {});
  /** @param {Record<string, unknown>} message */
  const send = (message) => socket.send(JSON.stringify(message));
  return { socket, received, closed, send };
}

test("connect: true once for an admitted call, false for anything else", (t) => {
  captureLogs(t);
  const limits = createLimits({ limits: smallLimits({ maxConcurrentCalls: 1 }) });
  assert.equal(limits.connect("CAUNKNOWN"), false, "never admitted");
  assert.equal(limits.connect(undefined), false);
  assert.equal(limits.admit({ callSid: "CA1", from: CALLER }).action, "allow");
  assert.equal(limits.admit({ callSid: "CA2", from: OTHER }).action, "reject");
  assert.equal(limits.connect("CA2"), false, "refused by admit");
  assert.equal(limits.connect("CA1"), true);
  assert.equal(limits.connect("CA1"), false, "only once");
  assert.equal(limits.running, 1);
  limits.end("CA1");
  assert.equal(limits.connect("CA1"), false, "ended calls cannot connect again");
});

test("admit: a second request for the same call is counted once and restarts the wait for its WebSocket", (t) => {
  const logged = captureLogs(t);
  /** @type {{ fn: () => void, cleared: boolean }[]} */
  const timers = [];
  const limits = createLimits({
    limits: smallLimits({ maxConcurrentCalls: 1, maxCallsPerCallerPerDay: 1 }),
    setTimer: /** @type {any} */ ((/** @type {() => void} */ fn) => (timers.push({ fn, cleared: false }), timers.at(-1))),
    clearTimer: /** @type {any} */ ((/** @type {{ cleared: boolean }} */ timer) => (timer.cleared = true)),
  });
  assert.equal(limits.admit({ callSid: "CA1", from: CALLER }).action, "allow");
  // The fallback URL redirects to /twiml with the same call SID: one slot and one counted call are enough.
  assert.equal(limits.admit({ callSid: "CA1", from: CALLER }).action, "allow");
  assert.equal(limits.running, 1);
  assert.equal(timers.length, 2);
  assert.equal(timers[0].cleared, true, "the first wait must not end the call later");
  assert.equal(limits.connect("CA1"), true);
  assert.equal(timers[1].cleared, true);

  // Once connected, another request changes nothing: no new wait, and no second socket.
  assert.equal(limits.admit({ callSid: "CA1", from: CALLER }).action, "allow");
  assert.equal(timers.length, 2);
  assert.equal(limits.connect("CA1"), false);
  limits.end("CA1");
  const ended = parseLogs(logged).filter((e) => e.event === "call_ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].callsToday, 1, "three requests, one counted call");
});

test("admit: repeating the request for a call cannot hold its slot beyond twice the wait", (t) => {
  captureLogs(t);
  const clock = { time: Date.parse("2027-01-10T12:00:00Z") };
  /** @type {number[]} */
  const waits = [];
  const limits = createLimits({
    limits: smallLimits(),
    now: () => clock.time,
    orphanMs: 60_000,
    setTimer: /** @type {any} */ ((/** @type {() => void} */ _fn, /** @type {number} */ ms) => (waits.push(ms), { unref() {} })),
    clearTimer: () => {},
  });
  limits.admit({ callSid: "CA1", from: CALLER });
  clock.time += 50_000;
  limits.admit({ callSid: "CA1", from: CALLER });
  clock.time += 50_000;
  limits.admit({ callSid: "CA1", from: CALLER });
  clock.time += 19_000;
  limits.admit({ callSid: "CA1", from: CALLER });
  assert.deepEqual(waits, [60_000, 60_000, 20_000, 1_000], "the wait ends 120 seconds after the first request at the latest");
});

test("admit: a request without a call SID is rejected and counts nowhere", (t) => {
  captureLogs(t);
  const limits = createLimits({ limits: smallLimits() });
  for (const callSid of [undefined, "", null, 42]) {
    assert.equal(limits.admit({ callSid, from: CALLER }).action, "reject");
  }
  assert.equal(limits.running, 0);
  assert.equal(limits.connect("unknown-1"), false);
});

test("connect: an admission that expired cannot connect any more", (t) => {
  captureLogs(t);
  /** @type {(() => void)[]} */
  const timers = [];
  const limits = createLimits({
    limits: smallLimits(),
    setTimer: /** @type {any} */ ((/** @type {() => void} */ fn) => (timers.push(fn), { unref() {} })),
    clearTimer: () => {},
  });
  assert.equal(limits.admit({ callSid: "CA1", from: CALLER }).action, "allow");
  timers[0]?.();
  assert.equal(limits.running, 0);
  assert.equal(limits.connect("CA1"), false);
});

test("over /ws a setup with a call SID that /twiml never admitted starts nothing and is closed with 1008", async (t) => {
  const { limits, logged } = setup(t);
  const { client, requests } = fakeClaude([{ deltas: ["Never."] }]);
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const ws = await openSocket(t, address);
  ws.send({ type: "setup", callSid: "CAFORGED0123456", from: CALLER, to: "+14155550123" });
  ws.send({ type: "prompt", voicePrompt: "Hello", last: true });
  assert.equal(await ws.closed, 1008);

  assert.deepEqual(ws.received, [], "nothing is spoken");
  assert.equal(requests.length, 0, "no model request");
  assert.equal(limits.running, 0);
  const events = parseLogs(logged);
  const rejected = events.filter((e) => e.event === "call_rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].callId, "123456");
  assert.equal(typeof rejected[0].reason, "string");
  assert.ok(!events.some((e) => e.event === "call_started" || e.event === "call_ended"));
  const output = logged.join("\n");
  assert.ok(!output.includes("CAFORGED0123456"), "the full call SID is logged");
  assert.ok(!output.includes(CALLER), "a phone number is logged");
});

test("the same admitted call SID on a second socket is rejected and the running call keeps its slot", async (t) => {
  const { limits, call, clock, hangup } = setup(t, { maxConcurrentCalls: 1 });
  const { client } = fakeClaude([]);
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  assert.ok(admitted(await call("CASAME000001")));

  const first = await openSocket(t, address);
  first.send({ type: "setup", callSid: "CASAME000001", from: CALLER });
  await until(() => first.received.length > 0);

  const second = await openSocket(t, address);
  second.send({ type: "setup", callSid: "CASAME000001", from: CALLER });
  assert.equal(await second.closed, 1008);
  assert.deepEqual(second.received, []);

  assert.equal(first.socket.readyState, WebSocket.OPEN, "the first call keeps running");
  assert.equal(limits.running, 1, "the rejected socket did not end the call");
  assertRejected(await call("CASAME000002", OTHER));
  // The first call is still counted: its end is charged to the real call, not to the rejected socket.
  clock.time += 61_000;
  first.socket.close();
  await first.closed;
  await until(() => limits.running === 0);
  assert.ok(admitted(await call("CASAME000003", OTHER)));
  hangup("CASAME000003");
});

test("with one call allowed, no second session can be started through /ws alone", async (t) => {
  const { limits, call } = setup(t, { maxConcurrentCalls: 1 });
  const { client, requests } = fakeClaude([]);
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  assert.ok(admitted(await call("CAONLY000001")));
  const real = await openSocket(t, address);
  real.send({ type: "setup", callSid: "CAONLY000001", from: CALLER });
  await until(() => real.received.length > 0);

  for (const sid of ["CAEXTRA00001", "CAEXTRA00002", "CAEXTRA00003"]) {
    const extra = await openSocket(t, address);
    extra.send({ type: "setup", callSid: sid, from: OTHER });
    extra.send({ type: "prompt", voicePrompt: "Hi", last: true });
    assert.equal(await extra.closed, 1008);
    assert.deepEqual(extra.received, []);
  }
  assert.equal(limits.running, 1);
  assert.equal(requests.length, 0);
});

// The time limit turns a broken guard into a failure: without it the test would wait for log lines that never come.
test("a second setup on the same socket is ignored and changes no counter", { timeout: 10_000 }, async (t) => {
  const { limits, call, logged } = setup(t, { maxConcurrentCalls: 2 });
  const { client } = fakeClaude([]);
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  assert.ok(admitted(await call("CAFIRST00001")));
  assert.ok(admitted(await call("CASECOND0002", OTHER)));

  const ws = await openSocket(t, address);
  ws.send({ type: "setup", callSid: "CAFIRST00001", from: CALLER });
  await until(() => ws.received.length > 0);
  const spoken = ws.received.length;
  ws.send({ type: "setup", callSid: "CASECOND0002", from: OTHER });
  ws.send({ type: "setup", callSid: "CAFIRST00001", from: CALLER });
  await until(() => parseLogs(logged).filter((e) => e.event === "message_ignored").length === 2);

  assert.equal(ws.received.length, spoken, "the session did not restart");
  assert.equal(ws.socket.readyState, WebSocket.OPEN);
  assert.equal(limits.running, 2, "nothing was ended");
  // (Lines of other tests whose sockets close late may reach this capture, so only these two calls are looked at.)
  assert.ok(!parseLogs(logged).some((e) => e.event === "call_ended" && ["T00001", "ND0002"].includes(e.callId)));
  // The second call was not consumed: its own socket can still connect.
  const other = await openSocket(t, address);
  other.send({ type: "setup", callSid: "CASECOND0002", from: OTHER });
  await until(() => other.received.length > 0);
  assert.equal(other.socket.readyState, WebSocket.OPEN);
});

test("an admission that expired cannot connect over /ws", async (t) => {
  const logged = captureLogs(t);
  /** @type {(() => void)[]} */
  const timers = [];
  const limits = createLimits({
    limits: smallLimits(),
    setTimer: /** @type {any} */ ((/** @type {() => void} */ fn) => (timers.push(fn), { unref() {} })),
    clearTimer: () => {},
  });
  const { client, requests } = fakeClaude([]);
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  assert.equal(limits.admit({ callSid: "CALATE000001", from: CALLER }).action, "allow");
  timers[0]?.();

  const ws = await openSocket(t, address);
  ws.send({ type: "setup", callSid: "CALATE000001", from: CALLER });
  assert.equal(await ws.closed, 1008);
  assert.equal(requests.length, 0);
  assert.ok(parseLogs(logged).some((e) => e.event === "call_rejected"));
});

test("a whole simulated call still works with the admission rule", async (t) => {
  captureLogs(t);
  const limits = createLimits({ limits: smallLimits({ maxConcurrentCalls: 1 }) });
  const { client, requests } = fakeClaude([{ deltas: ["Hello ", "caller."] }]);
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const call = new SimulatedCall({ baseUrl });
  t.after(() => call.hangup());
  assert.equal((await call.setup()).relay, true);
  await call.nextUnprompted();
  assert.equal((await call.say("Hello")).text, "Hello caller.");
  assert.equal(requests.length, 1);
  assert.equal(limits.running, 1);
});
