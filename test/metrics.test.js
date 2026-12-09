// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { CallSession } from "../src/call/session.js";
import { createLimits } from "../src/limits.js";
import { createLatencyMetrics, percentile, WINDOW_SIZE } from "../src/metrics.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

/** A clock the test moves by hand. */
const fakeClock = () => {
  const clock = { time: 0, now: () => clock.time };
  return clock;
};

test("percentile uses the nearest rank and is null without samples", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([7], 95), 7);
  const samples = Array.from({ length: 100 }, (_, i) => 100 - i); // unsorted on purpose
  assert.equal(percentile(samples, 50), 50);
  assert.equal(percentile(samples, 95), 95);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
});

test("the latency is measured from the prompt to the first token and recorded once", () => {
  const clock = fakeClock();
  const metrics = createLatencyMetrics({ now: clock.now });
  assert.deepEqual(metrics.summary(), { samples: 0, p50Ms: null, p95Ms: null });

  clock.time = 1000;
  const turn = metrics.startTurn();
  clock.time = 1450;
  assert.equal(turn.firstToken(), 450);
  clock.time = 9000;
  assert.equal(turn.firstToken(), null, "later tokens of the same reply do not count");
  assert.deepEqual(metrics.summary(), { samples: 1, p50Ms: 450, p95Ms: 450 });
});

test("a turn that never gets a token leaves no sample", () => {
  const clock = fakeClock();
  const metrics = createLatencyMetrics({ now: clock.now });
  metrics.startTurn();
  clock.time = 5000;
  assert.equal(metrics.summary().samples, 0);
});

test("the window keeps the last 200 replies", () => {
  assert.equal(WINDOW_SIZE, 200);
  const clock = fakeClock();
  const metrics = createLatencyMetrics({ now: clock.now });
  // 200 slow replies (5000 ms), then 200 fast ones (100 ms): the slow ones must be gone.
  for (const ms of [...Array(200).fill(5000), ...Array(200).fill(100)]) {
    const turn = metrics.startTurn();
    clock.time += ms;
    turn.firstToken();
  }
  assert.deepEqual(metrics.summary(), { samples: 200, p50Ms: 100, p95Ms: 100 });
});

/**
 * @param {import("node:test").TestContext} t The session is closed when the test ends, so no timer outlives it.
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {Partial<ConstructorParameters<typeof CallSession>[0]>} [options]
 */
function startSession(t, script, options = {}) {
  const clock = fakeClock();
  const metrics = createLatencyMetrics({ now: clock.now });
  /** @type {Record<string, any>[]} */
  const sent = [];
  const session = new CallSession({
    client: fakeClaude(script).client,
    send: (message) => sent.push(message),
    latency: metrics,
    callId: "abc123",
    closingDelayMs: () => 0,
    ...options,
  });
  t.after(() => session.close());
  return { session, clock, metrics, sent };
}

test("a customer reply is timed to its first spoken token and logged as turn_completed", async (t) => {
  const logged = captureLogs(t);
  const { session, clock, metrics } = startSession(t, [{ deltas: ["[signals: none]\n", "Fine, ", "thanks."] }]);
  session.start();

  clock.time = 1000;
  const reply = session.onPrompt("Hello");
  // Everything above ran synchronously up to the model request; the first token comes later.
  clock.time = 1450;
  await reply;

  assert.deepEqual(metrics.summary(), { samples: 1, p50Ms: 450, p95Ms: 450 });
  const [turn] = parseLogs(logged).filter((e) => e.event !== "phase_changed");
  assert.equal(turn.event, "turn_completed");
  assert.deepEqual(
    { callId: turn.callId, phase: turn.phase, latencyMs: turn.latencyMs, inputTokens: turn.inputTokens, outputTokens: turn.outputTokens },
    { callId: "abc123", phase: "customer", latencyMs: 450, inputTokens: 10, outputTokens: 5 },
  );
  assert.equal(session.summary().turns, 1);
});

test("prompts that get no reply leave no sample and no pending measurement", async (t) => {
  captureLogs(t);
  // Briefing: the call has not started, prompts are ignored.
  const early = startSession(t, []);
  await early.session.onPrompt("Hello?");
  assert.equal(early.metrics.summary().samples, 0);

  // An interrupt that arrives before the model request started does not abort the reply, so the reply is still measured.
  const { session, clock, metrics, sent } = startSession(t, [{ deltas: ["Still ", "heard."] }]);
  session.start();
  clock.time = 100;
  const reply = session.onPrompt("Hello");
  session.onInterrupt("");
  clock.time = 900;
  await reply;
  assert.ok(sent.some((message) => message.token === "Still "));
  assert.equal(metrics.summary().samples, 1);
  assert.equal(metrics.summary().p50Ms, 800);
  session.close();
  assert.equal(sent.at(-1)?.last, true);
  // The call is over: a late prompt is ignored.
  await session.onPrompt("Anyone there?");
  assert.equal(metrics.summary().samples, 1);
});

test("call_ended carries p50 and p95, or null before any reply", (t) => {
  const logged = captureLogs(t);
  const clock = fakeClock();
  const metrics = createLatencyMetrics({ now: clock.now });
  const limits = createLimits({ now: clock.now, latency: metrics, teamNumbers: [], callerKey: () => "k".repeat(12) });

  limits.admit({ callSid: "CA000001", from: "+15555550100" });
  limits.end("CA000001", undefined, { outcome: "resolved", turns: 0 });
  for (const ms of [300, 500, 700, 900, 2000]) {
    const turn = metrics.startTurn();
    clock.time += ms;
    turn.firstToken();
  }
  limits.admit({ callSid: "CA000002", from: "+15555550100" });
  limits.end("CA000002", undefined, { outcome: "walked_out", turns: 5 });

  const [first, second] = parseLogs(logged).filter((e) => e.event === "call_ended");
  assert.equal(first.p50Ms, null);
  assert.equal(first.p95Ms, null);
  assert.equal(second.p50Ms, 700);
  assert.equal(second.p95Ms, 2000);
  assert.equal(second.latencySamples, 5);
  assert.equal(second.outcome, "walked_out");
  assert.equal(second.turns, 5);
});
