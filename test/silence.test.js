// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { debriefRequest, evaluateShift } from "../src/call/debrief.js";
import { applyTurn, initialMood } from "../src/call/mood.js";
import { CallSession, DEFAULT_SILENCE_MS, estimateSpeechMs } from "../src/call/session.js";
import * as dana from "../src/characters/customer-dana.js";
import * as supervisor from "../src/characters/supervisor.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

/** Timers that only fire when the test advances the clock. */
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

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** The texts of the utterances that were sent, in order. @param {Record<string, any>[]} sent */
function spoken(sent) {
  const texts = [];
  let current = "";
  for (const message of sent) {
    if (message.type !== "text") continue;
    current += message.token;
    if (message.last) {
      texts.push(current);
      current = "";
    }
  }
  return texts;
}

/** @param {import("node:test").TestContext} t @param {Parameters<typeof fakeClaude>[0]} script */
function startSession(t, script) {
  captureLogs(t);
  const timers = fakeTimers();
  /** @type {Record<string, any>[]} */
  const sent = [];
  const { client, requests } = fakeClaude(script);
  const session = new CallSession({ client, send: (message) => sent.push(message), timers, closingDelayMs: () => 0, maxElapsedMs: Infinity }); // no budget timer: these tests look at the silence timer alone
  t.after(() => session.close());
  session.start();
  return { session, timers, sent, requests };
}

/** How long after `text` was spoken the silence timer fires. @param {string} text */
const silenceAfter = (text) => estimateSpeechMs(text) + DEFAULT_SILENCE_MS;
/** The caller first hears the supervisor's welcome greeting, then the customer's opening line. */
const FIRST = `${supervisor.FIRST_TIME_GREETING} ${dana.OPENING_LINE}`;

test("a silent caller gets a nudge from the customer, and silence counts against them", async (t) => {
  const { timers, sent, requests } = startSession(t, []);
  timers.advance(silenceAfter(FIRST) - 1);
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE], "nothing before the silence budget is over");
  timers.advance(1);
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.SILENCE_LINES[0]]);
  assert.equal(requests.length, 0, "the nudge is a fixed line, no model call");
});

test("a caller who never speaks ends the shift: three silences take her from seven to ten", async (t) => {
  const { timers, sent, requests } = startSession(t, [{ deltas: ["You never said a word. ", "Call again."] }]);
  let last = FIRST;
  for (const line of dana.SILENCE_LINES.slice(0, 2)) {
    timers.advance(silenceAfter(last));
    last = line;
  }
  timers.advance(silenceAfter(last));
  await tick();
  await tick();
  assert.deepEqual(spoken(sent).slice(0, 4), [dana.OPENING_LINE, ...dana.SILENCE_LINES.slice(0, 2), dana.WALK_OUT_LINE]);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].messages[0].content,
    debriefRequest(evaluateShift(applyTurn(applyTurn(applyTurn(initialMood(7), ["silence"]), ["silence"]), ["silence"]), "walked_out")),
  );
});

test("a prompt stops the silence timer, and it starts again when her reply has been sent", async (t) => {
  const { session, timers, sent } = startSession(t, [{ deltas: ["[signals: none]\n", "Hello?"] }]);
  timers.advance(silenceAfter(FIRST) - 10);
  const reply = session.onPrompt("Hi, how can I help?");
  timers.advance(10);
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE], "no nudge while the caller has spoken");
  await reply;
  assert.equal(timers.pending, 1, "the timer runs again after her reply");
  timers.advance(silenceAfter("Hello?"));
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, "Hello?", dana.SILENCE_LINES[0]]);
});

test("silenceMs 0 switches the silence timer off", async (t) => {
  captureLogs(t);
  const timers = fakeTimers();
  const session = new CallSession({ client: fakeClaude([]).client, send: () => {}, timers, silenceMs: 0, maxElapsedMs: Infinity });
  t.after(() => session.close());
  session.start();
  assert.equal(timers.pending, 0);
});

test("no silence is counted while a model reply is being generated, however long it takes", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { session, timers, sent } = startSession(t, [{ deltas: ["[signals: none]\n", "Hello?"], gate }]);
  const reply = session.onPrompt("Let me look that up.");
  await tick();
  timers.advance(10 * 60_000);
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE], "no nudge while her reply is not finished");
  release();
  await reply;
  timers.advance(silenceAfter("Hello?"));
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, "Hello?", dana.SILENCE_LINES[0]]);
});

test("an interruption that is not followed by a prompt still leaves the silence timer running", async (t) => {
  const { session, timers, sent } = startSession(t, []);
  timers.advance(2000);
  session.onInterrupt("Finally");
  timers.advance(silenceAfter(""));
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.SILENCE_LINES[0]]);
});
