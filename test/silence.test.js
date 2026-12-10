// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { debriefRequest, evaluateShift } from "../src/call/debrief.js";
import { applyTurn, initialMood } from "../src/call/mood.js";
import { CallSession, DEFAULT_SILENCE_FOLLOWUP_MS, DEFAULT_SILENCE_MS, estimateSpeechMs, isUnintelligible } from "../src/call/session.js";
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
/** How long after her nudge `text` was spoken the next silence is counted. @param {string} text */
const followupAfter = (text) => estimateSpeechMs(text) + DEFAULT_SILENCE_FOLLOWUP_MS;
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

test("a caller who says one thing and then nothing is walked out: three silences take her from seven to ten", async (t) => {
  const { session, timers, sent, requests } = startSession(t, [
    { deltas: ["[signals: honest_unknown]\n", "Hello?"] },
    { deltas: ["You went quiet on her. ", "Call again."] },
  ]);
  await session.onPrompt("Hi there.");
  timers.advance(silenceAfter("Hello?"));
  let last = dana.SILENCE_LINES[0];
  for (const line of dana.SILENCE_LINES.slice(1, 2)) {
    timers.advance(followupAfter(last));
    last = line;
  }
  timers.advance(followupAfter(last));
  await tick();
  await tick();
  assert.deepEqual(spoken(sent).slice(0, 5), [dana.OPENING_LINE, "Hello?", ...dana.SILENCE_LINES.slice(0, 2), dana.WALK_OUT_LINE]);
  assert.equal(requests.length, 2);
  assert.equal(session.summary().outcome, "walked_out");
  const state = [["silence"], ["silence"], ["silence"]].reduce((mood, signals) => applyTurn(mood, signals), applyTurn(initialMood(7), []));
  assert.equal(requests[1].messages.at(-1).content, debriefRequest(evaluateShift(state, "walked_out"), dana.NAME));
});

test("a caller who never says a word hears the nudge, then the supervisor's goodbye, then `end`", async (t) => {
  const { session, timers, sent, requests } = startSession(t, []);
  timers.advance(silenceAfter(FIRST));
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.SILENCE_LINES[0]]);
  timers.advance(followupAfter(dana.SILENCE_LINES[0]) - 1);
  assert.equal(spoken(sent).length, 2, "the goodbye waits until ten seconds after the nudge has played");
  timers.advance(1);
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.SILENCE_LINES[0], supervisor.SILENT_GOODBYE_LINE]);
  const goodbye = sent.filter((m) => m.type === "text").at(-1);
  assert.equal(goodbye?.lang, supervisor.VOICE.language, "in the supervisor's voice");
  timers.advance(0); // closingDelayMs is zero here
  assert.equal(sent.at(-1)?.type, "end");
  assert.equal(session.summary().outcome, "silent");
  assert.equal(requests.length, 0, "no model call");
  assert.equal(timers.pending, 0);
});

test("the end after the goodbye waits for the estimated playback", async (t) => {
  captureLogs(t);
  const timers = fakeTimers();
  /** @type {Record<string, any>[]} */
  const sent = [];
  const session = new CallSession({ client: fakeClaude([]).client, send: (m) => sent.push(m), timers, maxElapsedMs: Infinity });
  t.after(() => session.close());
  session.start();
  timers.advance(silenceAfter(FIRST));
  timers.advance(followupAfter(dana.SILENCE_LINES[0]));
  assert.ok(!sent.some((m) => m.type === "end"));
  timers.advance(estimateSpeechMs(supervisor.SILENT_GOODBYE_LINE));
  assert.equal(sent.at(-1)?.type, "end");
});

test("a caller who spoke and then nothing keeps the walk-out path, a caller who said nothing does not", async (t) => {
  const { session, timers, sent } = startSession(t, [{ deltas: ["[signals: honest_unknown]\n", "Hello?"] }]);
  await session.onPrompt("Hi there.");
  timers.advance(silenceAfter("Hello?"));
  timers.advance(followupAfter(dana.SILENCE_LINES[0]));
  assert.ok(!spoken(sent).includes(supervisor.SILENT_GOODBYE_LINE));
  assert.equal(spoken(sent).at(-1), dana.SILENCE_LINES[1]);
});

for (const input of ["", "   ", "uh", "Hm.", "um, uh", "a", "?!"]) {
  test(`unintelligible input ${JSON.stringify(input)} gets a fixed request to repeat, with no model call and no mood change`, async (t) => {
    const { session, timers, sent, requests } = startSession(t, []);
    await session.onPrompt(input);
    assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.REPEAT_LINE]);
    assert.equal(requests.length, 0);
    assert.equal(session.evaluation, null);
    assert.equal(timers.pending, 1, "the silence timer runs again");
  });
}

test("numbers and spoken yes sounds are intelligible, fillers are not", () => {
  for (const input of ["5", "42", "1234", "mhm", "Mhm.", "uh-huh", "Uh huh", "mm-hmm", "No", "ok"]) {
    assert.equal(isUnintelligible(input), false, input);
  }
  for (const input of ["", "uh", "Hm.", "um, uh", "a", "?!", "oh"]) assert.equal(isUnintelligible(input), true, input);
});

test("words of two letters are intelligible", async (t) => {
  const { session, sent, requests } = startSession(t, [{ deltas: ["[signals: honest_unknown]\n", "What?"] }]);
  await session.onPrompt("No");
  assert.equal(requests.length, 1);
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, "What?"]);
});

test("unintelligible input leaves her history alone and the mood unchanged", async (t) => {
  const { session, sent, requests } = startSession(t, [{ deltas: ["[signals: honest_unknown]\n", "What?"] }]);
  await session.onPrompt("uh");
  await session.onPrompt("Hello, this is support.");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages, [...dana.seed(), { role: "user", content: "[mood: 7]\nHello, this is support." }]);
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.REPEAT_LINE, "What?"]);
});

test("a second unintelligible input in a row counts as a silence, like the timer", async (t) => {
  const { session, timers, sent, requests } = startSession(t, [{ deltas: ["[signals: honest_unknown]\n", "What?"] }]);
  await session.onPrompt("uh");
  await session.onPrompt("hm");
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.REPEAT_LINE, dana.SILENCE_LINES[0]]);
  assert.equal(requests.length, 0);
  // The silence went into the mood engine: the debrief evidence of a later walk-out shows it.
  await session.onPrompt("Hello, this is support.");
  assert.match(requests[0].messages.at(-1).content, /^\[mood: 8\]/);
  timers.advance(0);
});

test("an intelligible prompt in between lets her ask to repeat again", async (t) => {
  const { session, sent } = startSession(t, [{ deltas: ["[signals: honest_unknown]\n", "What?"] }]);
  await session.onPrompt("uh");
  await session.onPrompt("Hello, this is support.");
  await session.onPrompt("hm");
  assert.deepEqual(spoken(sent), [dana.OPENING_LINE, dana.REPEAT_LINE, "What?", dana.REPEAT_LINE]);
});

test("a caller who only mumbles ends the call by the goodbye, never by a model", async (t) => {
  const { session, timers, sent, requests } = startSession(t, []);
  await session.onPrompt("uh");
  await session.onPrompt("hm"); // silence, nudge
  timers.advance(followupAfter(dana.SILENCE_LINES[0]));
  assert.equal(spoken(sent).at(-1), supervisor.SILENT_GOODBYE_LINE);
  assert.equal(session.summary().outcome, "silent");
  assert.equal(requests.length, 0);
});

test("a hang-up in the middle of a reply aborts the model call, stops every timer and logs `hung_up`", async (t) => {
  captureLogs(t);
  const timers = fakeTimers();
  let aborted = false;
  /** @type {any} */
  const inner = fakeClaude([{ deltas: ["[signals: honest_unknown]\n", "Well, "], gate: new Promise(() => {}) }]);
  const client = {
    messages: {
      /** @param {unknown} params */
      stream(params) {
        const stream = inner.client.messages.stream(params);
        const abort = stream.abort;
        stream.abort = () => {
          aborted = true;
          abort();
        };
        return stream;
      },
    },
  };
  const session = new CallSession({ client: /** @type {any} */ (client), send: () => {}, timers, closingDelayMs: () => 0, maxCallMs: 600_000 });
  session.start();
  const reply = session.onPrompt("Hello?");
  await tick();
  await tick();
  assert.equal(inner.requests.length, 1);
  session.close();
  await reply;
  assert.ok(aborted, "the model call was aborted");
  assert.equal(timers.pending, 0, "no timer is left");
  assert.equal(session.summary().outcome, "hung_up");
  const before = inner.requests.length;
  timers.advance(10 * 60_000);
  await session.onPrompt("Still there?");
  session.onInterrupt("x");
  assert.equal(inner.requests.length, before, "no model call after the hang-up");
});

test("a prompt stops the silence timer, and it starts again when her reply has been sent", async (t) => {
  const { session, timers, sent } = startSession(t, [{ deltas: ["[signals: honest_unknown]\n", "Hello?"] }]);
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
  const { session, timers, sent } = startSession(t, [{ deltas: ["[signals: honest_unknown]\n", "Hello?"], gate }]);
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

test("after her nudge, a caller who never spoke and mumbles twice hears the goodbye, like the timer path", async (t) => {
  const { session, timers, sent, requests } = startSession(t, []);
  timers.advance(silenceAfter(FIRST));
  assert.equal(spoken(sent).at(-1), dana.SILENCE_LINES[0]);
  await session.onPrompt("uh");
  await session.onPrompt("hm");
  assert.equal(spoken(sent).at(-1), supervisor.SILENT_GOODBYE_LINE);
  assert.equal(session.summary().outcome, "silent");
  assert.equal(requests.length, 0);
});
