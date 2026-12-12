// @ts-check
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { Conversation } from "../src/agent.js";
import { CallSession } from "../src/call/session.js";
import { OFFER_FOLLOWS } from "../src/call/debrief.js";
import { chooseSignals, compareChanges, isRewindNo, isRewindYes, replayMood } from "../src/call/rewind.js";
import { initialMood, applyTurn } from "../src/call/mood.js";
import * as dana from "../src/characters/customer-dana.js";
import * as supervisor from "../src/characters/supervisor.js";
import { firstTimePlan } from "../src/call/plan.js";
import { loadConfig } from "../src/settings.js";
import { createShiftReports } from "../src/shift/reports.js";
import { scriptedModel } from "../sim/fake-model.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { validateScript, wantsFakeSignals } from "../sim/script.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude, until } from "./fake-claude.js";

const REWIND_ON = { enabled: true, offerMs: 7000, replayMs: 40_000 };
const DEBRIEF = "That was rough. Try saying sorry first.";
const reply = (/** @type {string} */ signals, /** @type {string} */ spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });
const flat = (/** @type {string} */ spoken) => ({ deltas: [spoken] });
const debrief = { deltas: [DEBRIEF] };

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

/** What the phone would play, in order. @param {SimulatedCall} call */
const callTexts = (call) => utterances(/** @type {Record<string, any>[]} */ (call.received)).map((u) => u.text);

/** @param {Record<string, any>[]} sent */
function utterances(sent) {
  /** @type {{ lang?: string, text: string }[]} */
  const list = [];
  /** @type {{ lang?: string, text: string } | null} */
  let current = null;
  for (const message of sent) {
    if (message.type !== "text") continue;
    current ??= { lang: message.lang, text: "" };
    current.text += message.token;
    if (message.last) {
      list.push(current);
      current = null;
    }
  }
  return list;
}

/**
 * A session on fake timers with a scripted model and a shift report.
 *
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {Partial<Omit<ConstructorParameters<typeof CallSession>[0], "client">> & { client?: (client: any) => any }} [options]
 */
function start(t, script, { client: wrap, ...options } = {}) {
  const logs = captureLogs(t);
  const timers = fakeTimers();
  /** @type {Record<string, any>[]} */
  const sent = [];
  const fake = fakeClaude([...script]);
  // The clock follows the real one, plus what the tests skip: an answer to the replayed line comes after the accepting answer's tail.
  let skewMs = 0;
  const reports = createShiftReports();
  const shift = reports.start({ team: false, startMood: dana.START_MOOD });
  const session = new CallSession({
    client: wrap?.(fake.client) ?? fake.client,
    send: (m) => sent.push(m),
    timers,
    closingDelayMs: () => 0,
    rewind: REWIND_ON,
    shift,
    now: () => Date.now() + skewMs,
    ...options,
  });
  const onPrompt = session.onPrompt.bind(session);
  session.onPrompt = (text) => {
    if (session.phase === "rewind") skewMs += 3000;
    return onPrompt(text);
  };
  t.after(() => session.close());
  session.start();
  return { session, timers, sent, requests: fake.requests, logs, reports, shift };
}

const events = (/** @type {string[]} */ logs, /** @type {string} */ name) => parseLogs(logs).filter((e) => e.event === name);
const texts = (/** @type {Record<string, any>[]} */ sent) => utterances(sent).map((u) => u.text);
const CODE = /^Your shift code is/;

/** Rounds 1 and 2 of a shift that ends in a walk-out: round one is the worst (two points, earliest on a tie). */
const WALK_OUT_AT_ONE = [reply("rude", "That was rude of you."), reply("rude", "I am leaving."), debrief];
/** Apology, then a rude remark (the worst round, number two), then a walk-out. */
const WALK_OUT_AT_TWO = [reply("apology", "Fine, whatever."), reply("rude", "How dare you."), reply("rude", "I am done."), debrief];

/**
 * A client that records which streams were aborted (by the index of the request).
 *
 * @param {any} client
 * @param {number[]} aborted
 * @param {() => number} next Gives the index of the request that starts now.
 */
function spyOnAborts(client, aborted, next) {
  return {
    messages: {
      stream(/** @type {unknown} */ params) {
        const index = next();
        const stream = client.messages.stream(params);
        const wrapper = {
          on(/** @type {string} */ name, /** @type {(delta: string) => void} */ listener) {
            stream.on(name, listener);
            return wrapper;
          },
          abort() {
            aborted.push(index);
            stream.abort();
          },
          finalMessage: () => stream.finalMessage(),
        };
        return wrapper;
      },
    },
  };
}

/** @param {ReturnType<typeof start>["session"]} session @param {string[]} says */
async function say(session, ...says) {
  for (const text of says) await session.onPrompt(text);
}

test("after a debrief with a worst round the supervisor offers the replay instead of the code, and her request says so", async (t) => {
  const { session, sent, requests, logs } = start(t, WALK_OUT_AT_TWO);
  await say(session, "hello there", "you are rude", "you are very rude");
  assert.equal(session.phase, "rewind_offer");
  const list = utterances(sent);
  assert.equal(list.at(-1)?.text, supervisor.REWIND_OFFER_PHONE_LINE);
  assert.equal(list.at(-1)?.lang, supervisor.VOICE.language);
  assert.ok(!texts(sent).some((text) => CODE.test(text)), "the code comes last");
  const request = String(requests.at(-1).messages.at(-1).content);
  assert.ok(request.startsWith("[shift over]"));
  assert.ok(request.endsWith(OFFER_FOLLOWS), "one factual line: an offer follows");
  assert.deepEqual(events(logs, "rewind_offered").map((e) => [e.offered, e.reason]), [[true, undefined]]);
});

test("a browser caller is only told to say yes, a phone caller may press one", async (t) => {
  const browser = start(t, WALK_OUT_AT_ONE, { call: { from: "client:alice" } });
  await say(browser.session, "hello", "hello again");
  assert.equal(texts(browser.sent).at(-1), supervisor.REWIND_OFFER_BROWSER_LINE);
  assert.ok(!/press/i.test(supervisor.REWIND_OFFER_BROWSER_LINE));
  const phone = start(t, WALK_OUT_AT_ONE, { call: { from: "+15555550100" } });
  await say(phone.session, "hello", "hello again");
  assert.equal(texts(phone.sent).at(-1), supervisor.REWIND_OFFER_PHONE_LINE);
});

test("no offer with REWIND off: the code follows as before, and the request has no offer line", async (t) => {
  const { session, sent, requests, logs, timers } = start(t, WALK_OUT_AT_ONE, { rewind: { ...REWIND_ON, enabled: false } });
  await say(session, "hello", "hello again");
  assert.equal(session.phase, "debrief");
  assert.match(texts(sent).at(-1) ?? "", CODE);
  assert.ok(!String(requests.at(-1).messages.at(-1).content).includes("replay"));
  assert.deepEqual(events(logs, "rewind_offered").map((e) => [e.offered, e.reason]), [[false, "off"]]);
  timers.advance(0);
  assert.equal(sent.at(-1)?.type, "end");
});

test("no offer when the mood never rose (no worst round), and the request says nothing is offered", async (t) => {
  const { session, sent, requests, logs } = start(t, [reply("apology, restated_problem", "Okay."), reply("ownership, concrete_step", "Fine."), reply("apology", "Thanks."), debrief]);
  await say(session, "I am sorry, nine days is a lot", "I will take care of it and send a replacement", "I am sorry again");
  assert.equal(session.summary().outcome, "resolved");
  assert.equal(session.phase, "debrief");
  assert.match(texts(sent).at(-1) ?? "", CODE);
  assert.ok(String(requests.at(-1).messages.at(-1).content).endsWith("only the shift code follows."));
  assert.deepEqual(events(logs, "rewind_offered").map((e) => [e.offered, e.reason]), [[false, "no_worst_round"]]);
});

test("no offer when the worst round is a silence round", async (t) => {
  const { session, sent, timers, logs } = start(t, [reply("apology", "Hello?"), debrief], { maxElapsedMs: Infinity });
  await session.onPrompt("I am sorry");
  // Four counted silences take her from six to ten; the first one is the worst round.
  for (let i = 0; i < 6 && session.phase === "customer"; i++) {
    timers.advance(60_000);
    for (let spin = 0; spin < 5; spin++) await new Promise((resolve) => setImmediate(resolve));
  }
  for (let spin = 0; spin < 30; spin++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.summary().outcome, "walked_out");
  assert.match(texts(sent).at(-1) ?? "", CODE);
  assert.deepEqual(events(logs, "rewind_offered").map((e) => [e.offered, e.reason]), [[false, "silence_round"]]);
});

test("the shift report is told that no rewind follows: REWIND off, no worst round, declined, timed out, hung up; not when it is accepted", async (t) => {
  const settled = (/** @type {ReturnType<typeof start>} */ r) => r.reports.get(r.shift.code)?.rewindSettled;
  const off = start(t, WALK_OUT_AT_ONE, { rewind: { ...REWIND_ON, enabled: false } });
  await say(off.session, "hello", "hello again");
  assert.equal(settled(off), true, "REWIND off");

  const declined = start(t, WALK_OUT_AT_ONE);
  await say(declined.session, "hello", "hello again");
  assert.equal(settled(declined), false, "offer open");
  await declined.session.onPrompt("Nope.");
  assert.equal(settled(declined), true, "declined");

  const timedOut = start(t, WALK_OUT_AT_ONE);
  await say(timedOut.session, "hello", "hello again");
  timedOut.timers.advance(7000);
  assert.equal(settled(timedOut), true, "timed out");

  const hungUp = start(t, WALK_OUT_AT_ONE);
  await say(hungUp.session, "hello", "hello again");
  hungUp.session.close();
  assert.equal(settled(hungUp), true, "hang-up during the offer");

  const accepted = start(t, WALK_OUT_AT_ONE);
  await say(accepted.session, "hello", "hello again");
  await accepted.session.onDtmf("1");
  assert.equal(settled(accepted), false, "accepted: the result is still to come");
});

/** The time check with every playback estimated at five seconds: 5 + 5 + 7 + 40 + 5 seconds on top of the clock, against 225. */
const TIGHT = { maxCallMs: 240_000, closingLeadMs: 15_000, closingDelayMs: () => 5000 };

test("the time check passes while the clock plus playback, window and replay fit before the closing lead", async (t) => {
  let clock = 0;
  const { session, logs } = start(t, WALK_OUT_AT_ONE, { ...TIGHT, now: () => clock });
  await say(session, "hello");
  clock = 160_000;
  await say(session, "hello again");
  assert.equal(session.phase, "rewind_offer");
  assert.deepEqual(events(logs, "rewind_offered").map((e) => [e.offered, e.reason]), [[true, undefined]]);
});

test("no offer without enough time: the reason is `time` and the code follows", async (t) => {
  let clock = 0;
  const { session, sent, logs } = start(t, WALK_OUT_AT_ONE, { ...TIGHT, now: () => clock });
  await say(session, "hello");
  clock = 170_000;
  await say(session, "hello again");
  assert.equal(session.phase, "debrief");
  assert.match(texts(sent).at(-1) ?? "", CODE);
  assert.deepEqual(events(logs, "rewind_offered").map((e) => [e.offered, e.reason]), [[false, "time"]]);
});

test("key one accepts: a new customer conversation says the line she said before the worst round, in her voice", async (t) => {
  const { session, sent, requests, logs } = start(t, [...WALK_OUT_AT_TWO, reply("apology", "Okay then.")]);
  await say(session, "hello there", "you are rude", "you are very rude");
  await session.onDtmf("1");
  assert.equal(session.phase, "rewind");
  const line = utterances(sent).at(-1);
  assert.deepEqual(line, { lang: dana.VOICE.language, text: "Fine, whatever." }, "the stage line is not spoken");
  assert.deepEqual(events(logs, "rewind_started").map(({ round, moodBefore, firstChange }) => [round, moodBefore, firstChange]), [[2, 6, 2]]);
  await session.onPrompt("I am so sorry");
  const replay = requests.at(-1);
  assert.equal(replay.system, requests[0].system, "same system prompt");
  assert.deepEqual(replay.messages.map((/** @type {{ role: string }} */ m) => m.role), ["user", "assistant", "user", "assistant", "user"], "roles alternate");
  assert.deepEqual(replay.messages.slice(0, 4), requests[1].messages.slice(0, 4), "a copy of the history before the worst round");
  assert.equal(replay.messages.at(-1).content, "[mood: 6]\nI am so sorry", "the mood note of the mood before the worst round");
  assert.equal(replay.messages.length, 5);
});

test("a spoken yes accepts, okay and mhm do not, other words are ignored", async (t) => {
  for (const yes of ["Yes.", "yeah", "Sure!", "let's go", "Go ahead.", "one", "1", "yes please"]) assert.equal(isRewindYes(yes), true, yes);
  for (const no of ["okay", "ok", "mhm", "uh-huh", "yes but I do not think that is fair", "no", "", "I guess so maybe"]) assert.equal(isRewindYes(no), false, no);
  assert.equal(isRewindNo("Nope."), true);
  assert.equal(isRewindNo("no way"), false);
  const { session, sent } = start(t, [...WALK_OUT_AT_ONE, reply("apology", "Fine.")]);
  await say(session, "hello", "hello again");
  for (const prompt of ["okay", "mhm", "uh-huh", "I was thinking about the feedback"]) await session.onPrompt(prompt);
  assert.equal(session.phase, "rewind_offer", "ignored");
  assert.equal(texts(sent).filter((text) => CODE.test(text)).length, 0);
  await session.onPrompt("Yeah.");
  assert.equal(session.phase, "rewind");
});

test("prompts and keys before the window opens are ignored, so a reaction to the feedback cannot accept an offer not heard yet", async (t) => {
  let clock = 0;
  const { session, timers, logs } = start(t, [...WALK_OUT_AT_ONE, reply("apology", "Fine.")], { closingDelayMs: () => 5000, now: () => clock });
  await say(session, "hello", "hello again");
  // The debrief plays first: nothing said while it plays counts.
  await session.onPrompt("yes");
  await session.onDtmf("1");
  await session.onDtmf("2");
  assert.equal(session.phase, "rewind_offer");
  clock = 4999;
  timers.advance(4999);
  await session.onPrompt("yes");
  assert.equal(session.phase, "rewind_offer");
  clock = 10_000;
  timers.advance(5001);
  await session.onPrompt("yes");
  assert.equal(session.phase, "rewind");
  assert.equal(events(logs, "rewind_started").length, 1);
});

test("a no, another key or no answer declines: the code follows at once, then end", async (t) => {
  for (const how of ["no", "key", "window"]) {
    const { session, sent, timers, logs } = start(t, WALK_OUT_AT_ONE);
    await say(session, "hello", "hello again");
    if (how === "no") await session.onPrompt("Nope.");
    else if (how === "key") await session.onDtmf("2");
    else timers.advance(7000);
    assert.equal(session.phase, "debrief", how);
    assert.match(texts(sent).at(-1) ?? "", CODE, how);
    assert.equal(sent.at(-1)?.type, "text", "end follows after the playback estimate");
    timers.advance(0);
    assert.equal(sent.at(-1)?.type, "end");
    assert.equal(session.phase, "ended");
    assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["declined", null]], how);
  }
});

test("the end after a declined offer waits only for the code, not for the debrief again", async (t) => {
  const delays = /** @type {string[]} */ ([]);
  const { session, timers } = start(t, WALK_OUT_AT_ONE, { closingDelayMs: (text) => (delays.push(text), 0) });
  await say(session, "hello", "hello again");
  await session.onPrompt("no");
  timers.advance(0);
  const last = delays.at(-1) ?? "";
  assert.ok(last.includes("Your shift code is"));
  assert.ok(!last.includes(DEBRIEF) && !last.includes(dana.WALK_OUT_LINE), "debrief and her last line are not waited for twice");
});

test("forgetting during the offer declines it: confirmation, code, end, and the star never reaches the model", async (t) => {
  for (const forget of /** @type {((s: CallSession) => Promise<void>)[]} */ ([(s) => s.onDtmf("*"), (s) => s.onPrompt("please forget me")])) {
    const { session, sent, requests, timers, logs } = start(t, WALK_OUT_AT_ONE);
    await say(session, "hello", "hello again");
    const before = requests.length;
    await forget(session);
    assert.deepEqual(texts(sent).slice(-2).map((text) => text === supervisor.NOTHING_TO_FORGET_LINE || CODE.test(text)), [true, true]);
    assert.equal(texts(sent).at(-2), supervisor.NOTHING_TO_FORGET_LINE);
    assert.match(texts(sent).at(-1) ?? "", CODE);
    assert.equal(requests.length, before, "no model request, the star key is no text");
    timers.advance(0);
    assert.equal(sent.at(-1)?.type, "end");
    assert.deepEqual(events(logs, "rewind_finished").map((e) => e.verdict), ["declined"]);
  }
});

test("forgetting during the replay ends it: confirmation, code, end", async (t) => {
  const { session, sent, requests, timers, logs, reports, shift } = start(t, WALK_OUT_AT_ONE);
  await say(session, "hello", "hello again");
  await session.onDtmf("1");
  const before = requests.length;
  await session.onDtmf("*");
  assert.equal(texts(sent).at(-2), supervisor.NOTHING_TO_FORGET_LINE);
  assert.match(texts(sent).at(-1) ?? "", CODE);
  assert.equal(requests.length, before);
  timers.advance(0);
  assert.equal(sent.at(-1)?.type, "end");
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["forgotten", null]]);
  assert.deepEqual(reports.get(shift.code)?.rewind, { round: 1, firstChange: 2, secondChange: null, verdict: "forgotten" });
});

test("a request to be forgotten during the debrief itself skips the offer", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { session, sent, logs, requests } = start(t, [reply("rude", "One."), reply("rude", "Two."), { deltas: [DEBRIEF], gate: /** @type {Promise<void>} */ (gate) }]);
  await session.onPrompt("hello");
  const second = session.onPrompt("hello again");
  await until(() => requests.length === 3 && session.phase === "debrief");
  await session.onPrompt("forget me");
  release();
  await second;
  assert.equal(session.phase, "debrief");
  assert.deepEqual(texts(sent).slice(-2).map((text) => text === supervisor.NOTHING_TO_FORGET_LINE || CODE.test(text)), [true, true]);
  assert.deepEqual(events(logs, "rewind_offered").map((e) => [e.offered, e.reason]), [[false, "forgotten"]]);
});

test("worst round one: the replay starts from the seed and says her opening line", async (t) => {
  const { session, sent, requests } = start(t, [...WALK_OUT_AT_ONE, reply("apology", "Okay, thank you.")]);
  await say(session, "hello", "hello again");
  await session.onDtmf("1");
  assert.deepEqual(utterances(sent).at(-1), { lang: dana.VOICE.language, text: dana.OPENING_LINE });
  await session.onPrompt("I am sorry");
  const replay = requests.at(-1);
  assert.equal(replay.messages.length, 3);
  assert.deepEqual(replay.messages.slice(0, 2), requests[0].messages.slice(0, 2), "the seed");
});

test("rounds and history turns are not one to one: silence rounds and fixed lines do not shift the replayed line", async (t) => {
  const { session, sent, requests, timers } = start(t, [reply("apology", "First reply."), reply("rude", "Second reply."), reply("rude", "Third."), debrief, reply("apology", "Better.")]);
  await session.onPrompt("I am sorry");
  timers.advance(60_000); // a counted silence: a round without a history turn, and a nudge nobody stores
  await session.onPrompt("you are rude");
  await session.onPrompt("you are very rude");
  assert.equal(session.phase, "rewind_offer");
  await session.onDtmf("1");
  assert.equal(utterances(sent).at(-1)?.text, "First reply.", "round three is the worst: the line before its prompt");
  await session.onPrompt("I am sorry");
  assert.equal(requests.at(-1).messages.length, 5);
});

test("an interrupted turn before the worst round is replayed as far as the caller heard it", async (t) => {
  const { session, sent } = start(t, [reply("apology", "Fine, whatever you say."), reply("rude", "How dare you."), reply("rude", "Done."), debrief, reply("apology", "Okay.")]);
  await session.onPrompt("I am sorry");
  session.onInterrupt("Fine, whatever");
  await say(session, "you are rude", "you are very rude");
  await session.onDtmf("1");
  assert.equal(utterances(sent).at(-1)?.text, "Fine, whatever");
});

test("the replay is scored on its own state: counted signals of earlier rounds still cap a calming signal", async (t) => {
  const { session, logs, timers } = start(t, [
    reply("apology", "A."),
    reply("apology", "B."),
    reply("rude", "C."),
    reply("rude", "D."),
    reply("rude", "E."),
    debrief,
    reply("apology", "Still cross."),
  ]);
  await say(session, "sorry one", "sorry two", "rude one", "rude two", "rude three");
  await session.onDtmf("1");
  await session.onPrompt("I am sorry");
  const finished = events(logs, "rewind_finished");
  assert.deepEqual(finished.map((e) => [e.verdict, e.secondChange]), [["better", 0]], "the third apology no longer counts, as the first time it would have");
  assert.equal(session.summary().outcome, "walked_out", "the shift's outcome is untouched");
  timers.advance(0);
});

test("an empty turn before the worst round is remembered: the replayed answer counts no_progress like the first time", async (t) => {
  let clock = 0;
  const { session, logs } = start(t, [reply("none", "A."), reply("none", "B."), reply("none", "C."), debrief, reply("none", "Hmm.")], { now: () => clock, maxElapsedMs: 100_000 });
  await say(session, "okay", "okay again");
  clock = 200_000;
  await say(session, "okay once more");
  assert.equal(session.phase, "rewind_offer");
  await session.onDtmf("1");
  clock += 3000;
  await session.onPrompt("okay");
  assert.deepEqual(events(logs, "rewind_started").map((e) => [e.round, e.moodBefore, e.firstChange]), [[2, 7, 1]]);
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["same", 1]]);
});

/** Plays a shift whose worst round is number two (a rude remark, plus two points) and returns the session at the replay. */
async function replayAt(/** @type {import("node:test").TestContext} */ t, /** @type {Parameters<typeof fakeClaude>[0]} */ replaySteps, options = {}) {
  const run = start(t, [...WALK_OUT_AT_TWO, ...replaySteps], options);
  await say(run.session, "hello there", "you are rude", "you are very rude");
  await run.session.onDtmf("1");
  return run;
}

test("verdict better: a calmer reply than the first try", async (t) => {
  const { session, sent, logs, reports, shift } = await replayAt(t, [reply("apology, ownership", "All right.")]);
  await session.onPrompt("I am sorry, I will take care of it");
  assert.deepEqual(texts(sent).slice(-3), ["All right.", supervisor.REWIND_LINES.better, texts(sent).at(-1)]);
  assert.match(texts(sent).at(-1) ?? "", CODE);
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["better", -2]]);
  assert.deepEqual(reports.get(shift.code)?.rewind, { round: 2, firstChange: 2, secondChange: -2, verdict: "better" });
  assert.equal(session.phase, "debrief");
});

test("verdict same: an equal change within the rules", async (t) => {
  const { session, sent, logs } = await replayAt(t, [reply("rude", "Hmph.")]);
  await session.onPrompt("you are rude again");
  assert.equal(texts(sent).at(-2), supervisor.REWIND_LINES.same);
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["same", 2]]);
});

test("verdict worse: a bigger rise than the first try", async (t) => {
  let clock = 0;
  const { session, sent, logs } = start(t, [reply("apology", "A."), reply("policy_recital", "B."), reply("apology", "C."), debrief, reply("rude", "Hmph.")], { now: () => clock, maxElapsedMs: 100_000 });
  await say(session, "sorry", "policy");
  clock = 200_000;
  await say(session, "sorry again");
  assert.equal(session.summary().outcome, "timeout");
  await session.onDtmf("1");
  clock += 3000;
  await session.onPrompt("you are rude");
  assert.equal(texts(sent).at(-2), supervisor.REWIND_LINES.worse);
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["worse", 2]]);
  assert.deepEqual(events(logs, "rewind_started").map((e) => [e.round, e.firstChange]), [[2, 1]]);
});

test("verdict unknown: a reply without a valid stage line is not praised", async (t) => {
  for (const broken of [flat("No stage line here."), { deltas: ["[signals: apology"] }]) {
    const { session, sent, logs, reports, shift } = await replayAt(t, [broken]);
    await session.onPrompt("I am sorry");
    assert.equal(texts(sent).at(-2), supervisor.REWIND_LINES.unknown);
    assert.match(texts(sent).at(-1) ?? "", CODE);
    assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["unknown", null]]);
    assert.deepEqual(reports.get(shift.code)?.rewind, { round: 2, firstChange: 2, secondChange: null, verdict: "unknown" });
  }
});

test("verdict unknown: a model failure during the replay", async (t) => {
  const { session, sent, logs } = await replayAt(t, [{ error: new Error("boom") }]);
  await session.onPrompt("I am sorry");
  assert.equal(texts(sent).at(-2), supervisor.REWIND_LINES.unknown);
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["unknown", null]]);
});

test("verdict silence: nothing after the replayed line ends it without a nudge", async (t) => {
  const { sent, timers, logs, reports, shift } = await replayAt(t, []);
  const spokenBefore = texts(sent).length;
  timers.advance(60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(texts(sent).slice(spokenBefore, -1), [supervisor.REWIND_LINES.silence], "no nudge from her");
  assert.match(texts(sent).at(-1) ?? "", CODE);
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["silence", null]]);
  assert.equal(reports.get(shift.code)?.rewind?.verdict, "silence");
});

test("an unintelligible answer in the replay is asked to repeat once, the second one counts as silence", async (t) => {
  const { session, sent } = await replayAt(t, []);
  await session.onPrompt("uh");
  assert.equal(texts(sent).at(-1), dana.REPEAT_LINE);
  await session.onPrompt("hm");
  assert.equal(texts(sent).at(-2), supervisor.REWIND_LINES.silence);
});

test("an interruption of the replay's reply aborts the replay request and ends the replay with what was counted", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  /** @type {number[]} */
  const aborted = [];
  let streams = 0;
  const { session, sent, logs } = start(t, [...WALK_OUT_AT_TWO, { deltas: ["[signals: apology]\n", "I understand your point of view."], gate: /** @type {Promise<void>} */ (gate) }], {
    client: (/** @type {any} */ client) => spyOnAborts(client, aborted, () => streams++),
  });
  await say(session, "hello there", "you are rude", "you are very rude");
  await session.onDtmf("1");
  const pending = session.onPrompt("I am sorry");
  await until(() => sent.some((message) => String(message.token).includes("I understand")));
  session.onInterrupt("I understand");
  release();
  await pending;
  assert.deepEqual(aborted, [4], "only the replay request was aborted");
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["better", -1]]);
  assert.equal(texts(sent).at(-2), supervisor.REWIND_LINES.better);
});

test("the replay logs its latency as a rewind turn and sends no whisper tip", async (t) => {
  const { session, sent, logs } = await replayAt(t, [reply("rude", "Hmph.")]);
  await session.onPrompt("you are rude");
  const turns = events(logs, "turn_completed");
  assert.equal(turns.at(-1)?.phase, "rewind");
  assert.ok(!texts(sent).some((text) => text.includes("Psst")), "no tip around the replay");
});

test("an interruption of the replayed line counts as `interrupted` for the replay turn only", async (t) => {
  const { session, logs } = await replayAt(t, [reply("none", "Hmm.")]);
  session.onInterrupt("Fine, whatev");
  await session.onPrompt("okay");
  // none counted by the model, one `interrupted` by the server: +1 against +2 the first time
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["better", 1]]);
});

test("the voice band follows the active mood: the replayed line and her reply are spoken for the replay, not for the shift's final mood", async (t) => {
  const voiceBands = { enabled: true, heatedFrom: 7, calmUntil: 3 };
  const { session, sent } = start(t, [...WALK_OUT_AT_ONE, reply("apology, restated_problem", "Okay.")], { voiceBands });
  await say(session, "hello", "hello again");
  await session.onDtmf("1");
  const list = utterances(sent);
  assert.equal(list.at(-1)?.text, dana.OPENING_LINE);
  assert.equal(list.at(-1)?.lang, "en-NZ", "mood seven before the worst round: heated");
  await session.onPrompt("I am sorry, so nine days");
  const answer = utterances(sent).filter((u) => u.text === "Okay.").at(-1);
  assert.equal(answer?.lang, "en-US", "mood five after the replayed answer: neutral, while the shift ended at ten (heated)");
});

test("the closing timer during the replay: out-of-time line, end, no code", async (t) => {
  const { sent, timers, logs } = await replayAt(t, [], { maxCallMs: 100_000, closingLeadMs: 15_000, silenceMs: 0 });
  timers.advance(85_000);
  assert.equal(texts(sent).at(-1), supervisor.OUT_OF_TIME_LINE);
  assert.ok(!texts(sent).some((text) => CODE.test(text)));
  timers.advance(0);
  assert.equal(sent.at(-1)?.type, "end");
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["out_of_time", null]]);
});

test("the closing timer during the offer: out-of-time line, end, no code", async (t) => {
  // The clock the time check reads says "at the start"; the timers are later, as when the model was slow: the window is still open at the closing lead.
  const { session, sent, timers, logs } = start(t, WALK_OUT_AT_ONE, { now: () => 0, maxCallMs: 100_000, closingLeadMs: 15_000, silenceMs: 0 });
  await say(session, "hello");
  timers.advance(80_000);
  await say(session, "hello again");
  assert.equal(session.phase, "rewind_offer");
  timers.advance(5000);
  assert.equal(session.phase, "ended");
  assert.equal(texts(sent).at(-1), supervisor.OUT_OF_TIME_LINE);
  assert.ok(!texts(sent).some((text) => CODE.test(text)));
  assert.deepEqual(events(logs, "rewind_finished").map((e) => e.verdict), ["out_of_time"]);
});

test("the hard limit during the replay logs out_of_time and closes the replay stream", async (t) => {
  const { session, timers, logs } = await replayAt(t, [], { maxCallMs: 100_000, closingLeadMs: 15_000, silenceMs: 0 });
  timers.advance(100_000);
  assert.equal(session.phase, "ended");
  assert.deepEqual(events(logs, "rewind_finished").map((e) => e.verdict), ["out_of_time"]);
});

test("a hang-up during the offer logs hung_up and starts nothing", async (t) => {
  const { session, logs, timers } = start(t, WALK_OUT_AT_ONE);
  await say(session, "hello", "hello again");
  session.close();
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["hung_up", null]]);
  assert.equal(timers.pending, 0, "every timer is cleared");
  session.close();
  assert.equal(events(logs, "rewind_finished").length, 1, "logged once");
});

test("a hang-up during the replay aborts the running replay request and logs hung_up", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  /** @type {number[]} */
  const aborted = [];
  let streams = 0;
  const { session, logs, timers, reports, shift, requests } = start(t, [...WALK_OUT_AT_TWO, { deltas: ["[signals: apology]\n", "Hmm."], gate: /** @type {Promise<void>} */ (gate) }], {
    client: (/** @type {any} */ client) => spyOnAborts(client, aborted, () => streams++),
  });
  await say(session, "hello there", "you are rude", "you are very rude");
  await session.onDtmf("1");
  const pending = session.onPrompt("I am sorry");
  await until(() => requests.length === 5);
  session.close();
  release();
  await pending;
  assert.deepEqual(aborted, [4], "the replay request, the fifth request of the call");
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["hung_up", null]]);
  assert.equal(timers.pending, 0);
  assert.equal(reports.get(shift.code)?.rewind?.verdict, "hung_up");
});

test("the shift report is not changed by the replay: rounds, outcome and evaluation stay as they were", async (t) => {
  const { session, reports, shift } = await replayAt(t, [reply("apology, ownership", "All right.")]);
  const before = structuredClone(reports.get(shift.code)?.rounds);
  await session.onPrompt("I am sorry, I will take care of it");
  const report = reports.get(shift.code);
  assert.deepEqual(report?.rounds, before);
  assert.equal(report?.outcome, "walked_out");
  assert.equal(session.evaluation?.rounds, 3);
});

test("logs of a whole rewind carry no words and no numbers of the call", async (t) => {
  const { session, logs } = await replayAt(t, [reply("apology", "All right.")]);
  await session.onPrompt("I am so very sorry about this");
  const all = logs.join("\n");
  for (const word of ["All right", "very sorry", "Fine, whatever", "Much better", "practise", "+1555"]) assert.ok(!all.includes(word), word);
  for (const line of parseLogs(logs).filter((e) => String(e.event).startsWith("rewind_"))) {
    for (const [name, value] of Object.entries(line)) {
      if (["level", "time", "event", "callId", "verdict", "reason"].includes(name)) continue;
      assert.ok(value === null || typeof value === "number" || typeof value === "boolean", `${line.event}.${name}`);
    }
  }
});

// --- pure parts

test("compareChanges", () => {
  assert.equal(compareChanges(2, -1), "better");
  assert.equal(compareChanges(2, 2), "same");
  assert.equal(compareChanges(1, 2), "worse");
  assert.equal(compareChanges(1, null), "unknown");
});

test("replayMood starts at the mood before the worst round with the signals of earlier rounds counted", () => {
  let state = initialMood(7);
  for (const signals of [["apology"], ["apology", "empathy"], ["rude"]]) state = applyTurn(state, signals);
  const worst = { round: 3, moodBefore: state.curve[2] ?? 0, moodAfter: state.curve[3] ?? 0, change: 2, signals: ["rude"], silence: false };
  const replay = replayMood(state, /** @type {any} */ (worst));
  assert.equal(replay.mood, state.curve[2]);
  assert.deepEqual(replay.counted, { apology: 2, empathy: 1 });
  assert.deepEqual(replay.rounds, []);
});

test("chooseSignals: the second empty turn in a row counts as no_progress", () => {
  const base = { state: initialMood(7), signals: [], wellFormed: true, serverCount: 0, late: false, temperament: dana.TEMPERAMENT };
  assert.deepEqual(chooseSignals({ ...base, emptyTurns: 0 }), { signals: [], emptyTurns: 1 });
  assert.deepEqual(chooseSignals({ ...base, emptyTurns: 1 }), { signals: ["no_progress"], emptyTurns: 2 });
  assert.deepEqual(chooseSignals({ ...base, emptyTurns: 1, wellFormed: false }), { signals: [], emptyTurns: 1 });
});

test("Conversation.fromHistory: a deep copy that alternates, whose original is never touched, even by an interruption", async () => {
  const original = fakeClaude([{ deltas: ["First answer."] }, { deltas: ["Second answer, quite a long one."] }]);
  const options = { ...(await import("../src/characters/index.js")).supervisorCharacter(), client: original.client, say: () => {} };
  const first = new Conversation({ ...options, seed: [{ role: "user", content: "Start." }, { role: "assistant", content: "Hello." }] });
  await first.respond("One");
  await first.respond("Two");
  const before = structuredClone(first.messages);
  const prefix = first.messages.slice(0, 4);

  const copy = fakeClaude([{ deltas: ["Replay answer, which is long."] }]);
  const second = Conversation.fromHistory(prefix, { ...options, client: copy.client });
  assert.notEqual(second.messages[0], prefix[0], "a deep copy");
  await second.respond("Different");
  second.interrupt("Replay");
  assert.deepEqual(first.messages, before, "the original is deep-equal after the replay and its interruption");
  assert.deepEqual(first.messages.slice(0, 4), prefix);
  second.messages.forEach((message, index) => assert.equal(message.role, index % 2 === 0 ? "user" : "assistant"));
  assert.equal(second.messages.length, 6);
  assert.equal(copy.requests[0].system, original.requests[0].system);
  assert.deepEqual(copy.requests[0].messages.slice(0, 4), prefix);
  // the copied prefix counts as given: an interruption never edits it
  second.interrupt("x");
  assert.deepEqual(second.messages.slice(0, 4), prefix);
});

test("Conversation.fromHistory rejects a history that does not alternate or does not end on the assistant", () => {
  const { client } = fakeClaude([]);
  const options = { ...supervisor.NAME && {}, system: "s", model: "m", maxTokens: 10, lines: { error: "e", noAnswer: "n" }, client, say: () => {} };
  assert.throws(() => Conversation.fromHistory([], options));
  assert.throws(() => Conversation.fromHistory([{ role: "user", content: "a" }], options));
  assert.throws(() => Conversation.fromHistory([{ role: "assistant", content: "a" }, { role: "user", content: "b" }], options));
  assert.doesNotThrow(() => Conversation.fromHistory([{ role: "user", content: [{ type: "text", text: "a" }] }, { role: "assistant", content: [{ type: "text", text: "b" }] }], options));
});

test("settings: REWIND on by default, off switches it off, the delays are checked and never echoed", () => {
  assert.deepEqual(loadConfig({}).rewind, { enabled: true, offerMs: 7000, replayMs: 40_000 });
  assert.equal(loadConfig({ REWIND: "off" }).rewind.enabled, false);
  assert.equal(loadConfig({ REWIND: "on" }).rewind.enabled, true);
  assert.equal(loadConfig({ REWIND: "" }).rewind.enabled, true);
  assert.deepEqual(loadConfig({ REWIND_OFFER_MS: "5000", REWIND_REPLAY_MS: "30000" }).rewind, { enabled: true, offerMs: 5000, replayMs: 30_000 });
  for (const [name, value] of [["REWIND", "maybe"], ["REWIND_OFFER_MS", "abc"], ["REWIND_OFFER_MS", "500"], ["REWIND_OFFER_MS", "7.5"], ["REWIND_OFFER_MS", "999999"], ["REWIND_REPLAY_MS", "-1"], ["REWIND_REPLAY_MS", "9999"]]) {
    assert.throws(
      () => loadConfig({ [/** @type {string} */ (name)]: value }),
      (error) => error instanceof Error && error.message.includes(/** @type {string} */ (name)) && !error.message.includes(/** @type {string} */ (value)),
      `${name}=${value}`,
    );
  }
});

test("the app offers the rewind by default: REWIND is on unless it is switched off", async (t) => {
  captureLogs(t);
  const { client } = fakeClaude([...WALK_OUT_AT_ONE]);
  const app = buildApp({ client, session: { closingDelayMs: () => 0 } });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const call = new SimulatedCall({ baseUrl });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted();
  await call.say("hello");
  await call.say("hello again");
  for (let i = 0; i < 200 && !callTexts(call).includes(supervisor.REWIND_OFFER_PHONE_LINE); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(callTexts(call).includes(supervisor.REWIND_OFFER_PHONE_LINE));
  assert.ok(!callTexts(call).some((text) => CODE.test(text)), "the code waits for the answer");
});

test("sim/scripts/rewind.json plays debrief, offer, yes, the replayed line, a new answer, the comparison and the code", async (t) => {
  captureLogs(t);
  const script = JSON.parse(readFileSync(new URL("../sim/scripts/rewind.json", import.meta.url), "utf8"));
  const steps = validateScript(script);
  const app = buildApp({
    client: /** @type {any} */ (scriptedModel({ firstDeltaMs: 1, deltaMs: 1, fakeSignals: wantsFakeSignals(script) })),
    session: { closingDelayMs: () => 20, rewind: { enabled: true, offerMs: 5000, replayMs: 40_000 } },
  });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const call = new SimulatedCall({ baseUrl });
  t.after(() => call.hangup());
  await call.setup();
  for (const step of steps) {
    // A two second pause is the caller waiting for her replayed line; the long one only has to let the debrief and the offer pass.
    if ("silence" in step) await new Promise((resolve) => setTimeout(resolve, step.silence === 2 ? 1700 : 150));
    else if ("say" in step) await call.say(step.say);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  const spoken = callTexts(call);
  const at = (/** @type {string} */ text) => spoken.indexOf(text);
  assert.ok(at(supervisor.REWIND_OFFER_PHONE_LINE) > 0, "offer");
  assert.ok(spoken.filter((text) => text === dana.OPENING_LINE).length === 2, "her opening line again");
  assert.ok(at(supervisor.REWIND_LINES.better) > at(supervisor.REWIND_OFFER_PHONE_LINE), "comparison");
  assert.match(spoken.at(-1) ?? "", CODE);
});

// ---- Edges found in review (LEG-76).

test("isRewindYes: runs of yes words and the two phrases count", () => {
  for (const yes of ["yeah, let's go", "yes, one", "Yes. One.", "yeah sure", "go ahead please"]) assert.equal(isRewindYes(yes), true, yes);
  for (const no of ["go", "let's", "yes, but no", "one two", "yes yes yes yes yes"]) assert.equal(isRewindYes(no), false, no);
});

test("accepting twice does not answer the replay: yes and key one, or yes, one, start it and nothing else", async (t) => {
  for (const second of ["key", "yes", "one"]) {
    let clock = 0;
    const { session, requests, logs, timers } = start(t, [...WALK_OUT_AT_TWO, reply("apology", "Okay then.")], { now: () => clock, closingDelayMs: () => 5000 });
    await say(session, "hello there", "you are rude", "you are very rude");
    clock = 20_000; // the window is open
    timers.advance(20_000);
    await session.onPrompt("yes, one");
    assert.equal(session.phase, "rewind");
    const before = requests.length;
    // Inside the first moments and before her line is over: the second input of the same answer.
    session.onInterrupt("Fine");
    if (second === "key") await session.onDtmf("1");
    else await session.onPrompt(second);
    clock += 1000;
    if (second !== "key") await session.onPrompt(second === "yes" ? "Yeah" : "1");
    assert.equal(session.phase, "rewind", "still inside her line: nothing was scored");
    clock += 2000;
    assert.equal(requests.length, before, second);
    // After her line the next answer counts, and the dropped input's interruption does not.
    clock += 10_000;
    await session.onPrompt("I am so sorry");
    assert.equal(requests.length, before + 1, second);
    assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["better", -1]], second);
  }
});

test("a real answer during the replayed line is not dropped, and its interruption counts", async (t) => {
  let clock = 0;
  const { session, requests, logs, timers } = start(t, [...WALK_OUT_AT_TWO, reply("none", "Hmm.")], { now: () => clock, closingDelayMs: () => 5000 });
  await say(session, "hello there", "you are rude", "you are very rude");
  clock = 20_000;
  timers.advance(20_000);
  await session.onDtmf("1");
  const before = requests.length;
  clock += 2000; // after the grace, before her line is over
  session.onInterrupt("Fine, whatev");
  await session.onPrompt("I am so sorry about that");
  assert.equal(requests.length, before + 1);
  // none counted by the model, one `interrupted` by the server: +1 against +2 the first time
  assert.deepEqual(events(logs, "rewind_finished").map((e) => [e.verdict, e.secondChange]), [["better", 1]]);
});

test("a second prompt during the replay reply scores one turn from the start state, with the mood note of moodBefore", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { session, sent, requests, logs, reports, shift } = start(t, [
    ...WALK_OUT_AT_TWO,
    { deltas: ["[signals: apology]\n", "Slow one."], gate: /** @type {Promise<void>} */ (gate) },
    reply("apology", "Second one."),
  ]);
  await say(session, "hello there", "you are rude", "you are very rude");
  await session.onDtmf("1");
  const first = session.onPrompt("I am sorry");
  await until(() => sent.some((message) => String(message.token).includes("Slow one"))); // counted already, not finished
  const second = session.onPrompt("I am really sorry");
  await until(() => requests.length === 6);
  release();
  await Promise.all([first, second]);
  assert.equal(requests[5].messages.at(-1).content, "[mood: 6]\nI am really sorry", "the note is moodBefore, not the mood after the superseded reply");
  const finished = events(logs, "rewind_finished");
  assert.deepEqual(finished.map((e) => [e.verdict, e.secondChange]), [["better", -1]], "one apology counted once, not twice");
  assert.equal(reports.get(shift.code)?.rewind?.secondChange, -1);
});

test("the answer window opens after the separate estimates of her lines and the offer line, from when the debrief began", async (t) => {
  let clock = 0;
  /** @type {string[]} */
  const delays = [];
  const { session, timers } = start(t, WALK_OUT_AT_ONE, {
    now: () => clock,
    closingDelayMs: (text) => (delays.push(text), text === supervisor.REWIND_OFFER_PHONE_LINE ? 4000 : 6000),
  });
  await session.onPrompt("hello");
  clock = 1000;
  await session.onPrompt("hello again");
  assert.equal(session.phase, "rewind_offer");
  // The debrief began at 1000 and plays 6000 ms (last line plus closing), then the offer line 4000 ms: the window opens at 11000.
  clock = 10_999;
  timers.advance(9999);
  await session.onPrompt("no");
  assert.equal(session.phase, "rewind_offer", "the window is not open yet");
  clock = 11_000;
  timers.advance(1);
  await session.onPrompt("no");
  assert.equal(session.phase, "debrief", "open: a no declines");
});

test("a yes or key one while the offer line plays is kept and applied when the window opens; one while the feedback plays is not", async (t) => {
  for (const how of ["prompt", "key", "feedback"]) {
    let clock = 0;
    const { session, timers, logs } = start(t, [...WALK_OUT_AT_ONE, reply("apology", "Fine.")], {
      now: () => clock,
      closingDelayMs: (text) => (text === supervisor.REWIND_OFFER_PHONE_LINE ? 4000 : 6000),
    });
    await session.onPrompt("hello");
    await session.onPrompt("hello again"); // the debrief began at 0: the offer line plays from 6000 to 10000
    clock = how === "feedback" ? 5000 : 7000;
    if (how === "key") await session.onDtmf("1");
    else await session.onPrompt("yes");
    assert.equal(session.phase, "rewind_offer", how);
    clock = 10_000;
    timers.advance(10_000);
    assert.equal(session.phase, how === "feedback" ? "rewind_offer" : "rewind", how);
    assert.equal(events(logs, "rewind_started").length, how === "feedback" ? 0 : 1, how);
  }
});

test("a second request to be forgotten while the confirmation is in flight is ignored", async (t) => {
  /** @type {() => void} */
  let finish = () => {};
  let deletions = 0;
  const memory = /** @type {import("../src/memory/store.js").MemoryStore} */ (/** @type {unknown} */ ({
    getCaller: async () => null,
    recordShift: async () => {},
    forgetCaller: async () => {
      deletions++;
      await new Promise((resolve) => (finish = () => resolve(undefined)));
      return true;
    },
    close: async () => {},
  }));
  for (const phase of ["rewind_offer", "rewind"]) {
    deletions = 0;
    const { session, sent, timers } = start(t, WALK_OUT_AT_ONE, { memory, plan: { ...firstTimePlan("+15555550100"), key: "abcdef012345" } });
    await say(session, "hello", "hello again");
    if (phase === "rewind") await session.onDtmf("1");
    const first = session.onDtmf("*");
    await new Promise((resolve) => setImmediate(resolve));
    await session.onPrompt("forget me");
    await session.onDtmf("*");
    assert.equal(deletions, 1, phase);
    finish();
    await first;
    assert.equal(texts(sent).filter((text) => text === supervisor.FORGOTTEN_LINE).length, 1, phase);
    assert.equal(texts(sent).filter((text) => CODE.test(text)).length, 1, phase);
    timers.advance(0);
    assert.equal(sent.filter((message) => message.type === "end").length, 1, phase);
  }
});

test("leaving the replay while her reply streams: `end` waits for the text already sent", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  /** @type {string[]} */
  const delays = [];
  const { session, sent } = start(t, [...WALK_OUT_AT_ONE, { deltas: ["[signals: apology]\n", "Half of what I wanted to say. ", "More."], gate: /** @type {Promise<void>} */ (gate) }], {
    closingDelayMs: (text) => (delays.push(text), 0),
  });
  await say(session, "hello", "hello again");
  await session.onDtmf("1");
  const pending = session.onPrompt("I am sorry");
  await until(() => sent.some((message) => String(message.token).includes("Half of")));
  delays.length = 0;
  await session.onDtmf("*");
  release();
  await pending;
  assert.ok(delays.some((text) => text.includes("Half of what I wanted to say.")), "her reply is part of what `end` waits for");
  assert.ok(!delays.some((text) => text.includes("That was rude")), "not her replayed line instead of her reply");
});

test("a restart or the time limit during the rewind logs its real reason", async (t) => {
  for (const [how, verdict] of /** @type {const} */ ([["restart", "restart"], ["time", "out_of_time"]])) {
    const { session, timers, logs } = start(t, WALK_OUT_AT_ONE, how === "time" ? { maxCallMs: 100_000, closingLeadMs: 15_000, silenceMs: 0 } : {});
    await say(session, "hello", "hello again");
    await session.onDtmf("1");
    if (how === "restart") session.endForRestart();
    else timers.advance(85_000);
    assert.deepEqual(events(logs, "rewind_finished").map((e) => e.verdict), [verdict], how);
  }
});

test("sim: the cue words are opt-in (fakeSignals), and rewind.json asks for them", () => {
  assert.equal(wantsFakeSignals([{ say: "hello" }]), false);
  assert.equal(wantsFakeSignals({ fakeSignals: true, steps: [{ say: "hello" }] }), true);
  assert.deepEqual(validateScript({ fakeSignals: true, steps: [{ say: "hello" }] }), [{ say: "hello" }]);
  assert.throws(() => validateScript({ fakeSignals: "yes", steps: [{ say: "hello" }] }), /fakeSignals/);
  assert.throws(() => validateScript({ steps: [{ say: "hello" }], extra: 1 }), /Unknown field "extra"/);
  assert.equal(wantsFakeSignals(JSON.parse(readFileSync(new URL("../sim/scripts/rewind.json", import.meta.url), "utf8"))), true);
});

test("sim: without fakeSignals a reply has no stage line and the debrief request gets a canned reply, as before", async () => {
  /** @param {{ fakeSignals?: boolean }} options */
  async function reply1(options) {
    const stream = /** @type {any} */ (scriptedModel({ firstDeltaMs: 1, deltaMs: 1, ...options })).messages.stream({ messages: [{ role: "user", content: "[mood: 7]\nPlease calm down" }] });
    let text = "";
    stream.on("text", (/** @type {string} */ delta) => (text += delta));
    await stream.finalMessage();
    return text;
  }
  assert.ok(!(await reply1({})).includes("[signals"));
  assert.ok((await reply1({ fakeSignals: true })).startsWith("[signals: told_to_calm_down]"));
});
