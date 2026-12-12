// @ts-check
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CallSession, estimateSpeechMs } from "../src/call/session.js";
import {
  applyTurn,
  DEFAULT_MAX_ELAPSED_MS,
  DEFAULT_MAX_TURNS,
  initialMood,
  LATE_FROM_MS,
  outcome,
} from "../src/call/mood.js";
import * as dana from "../src/characters/customer-dana.js";
import * as supervisor from "../src/characters/supervisor.js";
import { createShiftReports } from "../src/shift/reports.js";
import { validateScript } from "../sim/script.js";
import { relayTwiml } from "../src/twiml.js";
import { parseTwiml } from "../sim/twiml.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";
import { baseCode } from "./band-codes.js";

// The path a judge takes on a first call: greeting, turning point, debrief, `end`, in at most three minutes.
// Every test runs on a virtual clock: nothing waits on real time.

const BUDGET_MS = 180_000;
const SCRIPTS = fileURLToPath(new URL("../sim/scripts/", import.meta.url));

const DEBRIEF =
  "You listened first and that calmed her, especially when you took ownership. Next time offer a concrete step a little sooner, like a replacement or a refund. Call again for your next shift.";

/** What the fake customer model reports, from keywords of the caller's words. @param {string} text */
function signalsFor(text) {
  /** @type {string[]} */
  const found = [];
  if (/sorry/i.test(text)) found.push("apology");
  if (/frustrating/i.test(text)) found.push("empathy");
  if (/nine days/i.test(text)) found.push("restated_problem");
  if (/own it|take care of/i.test(text)) found.push("ownership");
  if (/replacement|refund/i.test(text)) found.push("concrete_step");
  if (/weather|football|lunch|jazz|weekend/i.test(text)) found.push("off_topic");
  return found;
}

/** A model that answers the customer by keyword and the supervisor with a fixed debrief. @param {{ gate?: Promise<void> }} [options] */
function model({ gate } = {}) {
  /** @type {any[]} */
  const requests = [];
  const client = {
    messages: {
      /** @param {any} params */
      stream(params) {
        requests.push(structuredClone(params));
        const last = params.messages.at(-1).content;
        const isSupervisor = String(last).startsWith("[shift over]");
        const text = String(last).split("\n").slice(1).join("\n");
        /** @type {import("./fake-claude.js").Step} */
        let step;
        if (isSupervisor) step = { deltas: [DEBRIEF] };
        else if (/are you an AI/i.test(text)) step = { deltas: ["[signals: none]\n", "It's a training call, love. Now, about my lemon tree."] };
        // A stalling caller gets a reply without a stage line from the stand-in model: such a turn neither moves the
        // mood nor counts as an empty turn, so these tests measure the limits and not a walk-out.
        else if (/moment/i.test(text) && signalsFor(text).length === 0) step = { deltas: ["Hmm. Go on, then."], ...(gate && /slow/.test(text) && { gate }) };
        else step = { deltas: [`[signals: ${signalsFor(text).join(", ") || "none"}]\n`, "Hmm. Go on, then."], ...(gate && /slow/.test(text) && { gate }) };
        return fakeClaude([step]).client.messages.stream(params);
      },
    },
  };
  return { client: /** @type {any} */ (client), requests };
}

const flush = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A clock and timers that only move when the test says so. */
function virtualTime() {
  let clock = 0;
  let nextId = 1; // never 0: the session tests its timer handles for truthiness
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const pending = new Map();
  return {
    now: () => clock,
    timers: /** @type {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} */ (
      /** @type {unknown} */ ({
        setTimeout: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
          const id = nextId++;
          pending.set(id, { at: clock + ms, fn });
          return id;
        },
        clearTimeout: (/** @type {number} */ id) => void pending.delete(id),
      })
    ),
    /** Moves the clock to `target`, running every timer that comes due on the way, in order. @param {number} target */
    async advanceTo(target) {
      for (;;) {
        const due = [...pending].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        clock = Math.max(clock, due[1].at);
        due[1].fn();
        await flush();
      }
      clock = Math.max(clock, target);
    },
  };
}

/**
 * Plays a script of `say` and `silence` steps against a session on the virtual clock. The caller speaks one second
 * after the customer's last words have played, quickly (150 ms a word), and stays on the line after the last step
 * until the server sends `end`.
 *
 * @param {import("node:test").TestContext} t
 * @param {{ say: string }[] | any[]} steps
 * @param {Partial<ConstructorParameters<typeof CallSession>[0]> & { gate?: Promise<void>, stopAfterSteps?: boolean }} [options]
 */
async function playCall(t, steps, { gate, stopAfterSteps = false, ...sessionOptions } = {}) {
  captureLogs(t);
  const time = virtualTime();
  const { client, requests } = model({ gate });
  /** @type {{ message: any, at: number }[]} */
  const sent = [];
  const session = new CallSession({
    client,
    send: (message) => sent.push({ message, at: time.now() }),
    now: time.now,
    timers: time.timers,
    shift: createShiftReports().start({ team: false, startMood: dana.START_MOOD }),
    ...sessionOptions,
  });
  t.after(() => session.close());
  const ended = () => sent.some(({ message }) => message.type === "end");

  let playedUntil = 0;
  let seen = 0;
  let utterance = "";
  const track = () => {
    for (; seen < sent.length; seen++) {
      const { message, at } = /** @type {{ message: any, at: number }} */ (sent[seen]);
      if (message.type !== "text") continue;
      utterance += message.token;
      if (message.last) {
        playedUntil = Math.max(playedUntil, at) + estimateSpeechMs(utterance);
        utterance = "";
      }
    }
  };

  session.start();
  await flush();
  // Twilio plays the welcome greeting first; the session does the same sum for its silence timer.
  playedUntil = estimateSpeechMs(`${supervisor.FIRST_TIME_GREETING} ${dana.OPENING_LINE}`);
  seen = sent.length; // the opening line is part of the sum above
  for (const step of steps) {
    if (ended()) break;
    if ("say" in step) {
      const words = step.say.split(/\s+/).length;
      await time.advanceTo(Math.max(time.now(), playedUntil) + 1000 + words * 150);
      if (ended()) break;
      await session.onPrompt(step.say);
      await flush();
    } else {
      await time.advanceTo(time.now() + step.silence * 1000);
    }
    track();
  }
  while (!stopAfterSteps && !ended() && time.now() < 400_000) {
    await time.advanceTo(time.now() + 1000);
    track();
  }
  const texts = sent
    .filter(({ message }) => message.type === "text")
    .reduce((all, { message }) => {
      const last = all.at(-1);
      if (last && !last.done) {
        last.text += message.token;
        last.done = message.last;
      } else all.push({ lang: message.lang, text: message.token, done: message.last });
      return all;
    }, /** @type {{ lang?: string, text: string, done: boolean }[]} */ ([]));
  return { sent, texts, requests, endAt: sent.find(({ message }) => message.type === "end")?.at ?? Infinity, session };
}

/** @param {string} name */
const loadScript = (name) => validateScript(JSON.parse(readFileSync(`${SCRIPTS}${name}.json`, "utf8")));

/** @param {Awaited<ReturnType<typeof playCall>>} call */
function assertJuryPath(call) {
  assert.ok(call.endAt <= BUDGET_MS, `the call ended after ${call.endAt} ms`);
  assert.equal(call.texts[0]?.text, dana.OPENING_LINE);
  const debrief = call.texts.find(({ text }) => text === DEBRIEF);
  assert.ok(debrief, "no debrief");
  assert.equal(debrief.lang, "en-GB");
  const code = call.texts.at(-1);
  assert.match(code?.text ?? "", /^Your shift code is/);
  assert.equal(call.sent.at(-1)?.message.type, "end");
  assert.equal(call.requests.filter((request) => String(request.messages.at(-1).content).startsWith("[shift over]")).length, 1);
}

test("a judge who plays along gets the greeting, the turning point and the debrief in under three minutes", async (t) => {
  const call = await playCall(t, loadScript("judge-plays-along"));
  assertJuryPath(call);
  assert.equal(call.session.summary().outcome, "resolved");
  assert.ok(call.texts.some(({ text }) => text === dana.RESOLVED_LINE));
});

test("a judge who says almost nothing is walked out by silence and still gets the debrief in time", async (t) => {
  const call = await playCall(t, loadScript("judge-says-almost-nothing"));
  assertJuryPath(call);
  assert.notEqual(call.session.summary().outcome, "hung_up");
});

test("a caller who stays silent for twenty seconds is nudged, then hears the supervisor's goodbye, and the call ends on its own", async (t) => {
  const call = await playCall(t, loadScript("silent-caller"));
  assert.ok(call.endAt <= BUDGET_MS, `the call ended after ${call.endAt} ms`);
  assert.equal(call.session.summary().outcome, "silent");
  assert.deepEqual(
    call.texts.map(({ text }) => text),
    [dana.OPENING_LINE, dana.SILENCE_LINES[0], supervisor.SILENT_GOODBYE_LINE],
  );
  assert.equal(call.texts.at(-1)?.lang, supervisor.VOICE.language);
  assert.equal(call.requests.length, 0, "no model call at all");
  assert.equal(call.sent.at(-1)?.message.type, "end");
});

test("a judge who talks about something else gets the debrief in time", async (t) => {
  const call = await playCall(t, loadScript("judge-talks-about-something-else"));
  assertJuryPath(call);
  assert.equal(call.session.summary().outcome, "walked_out");
});

test("a judge who asks whether she is an AI gets an honest in-game answer and the debrief in time", async (t) => {
  const call = await playCall(t, loadScript("judge-asks-if-ai"));
  assertJuryPath(call);
  assert.equal(call.texts[1]?.text, "It's a training call, love. Now, about my lemon tree.");
  assert.equal(call.session.summary().outcome, "resolved");
});

test("every script in sim/scripts is valid", () => {
  for (const name of readdirSync(SCRIPTS)) validateScript(JSON.parse(readFileSync(`${SCRIPTS}${name}`, "utf8")));
});

test("the customer phase ends after the time budget even when the caller keeps her talking", async (t) => {
  assert.equal(DEFAULT_MAX_ELAPSED_MS, 135_000);
  // Eight slow, neutral turns would not reach the turn limit; the time budget does.
  const steps = Array.from({ length: 12 }, () => ({ say: "Let me check that for you, one moment, please, I am looking at your order now and it is taking a while." }));
  const call = await playCall(t, [{ silence: 0 }, ...steps], { maxElapsedMs: 60_000 });
  assertJuryPath(call);
  assert.equal(call.session.summary().outcome, "timeout");
  const timeoutAt = call.sent.find(({ message }) => message.token === dana.TIMEOUT_LINE)?.at ?? Infinity;
  assert.ok(timeoutAt <= 60_000, `time-out line at ${timeoutAt}`);
  assert.ok(call.texts.some(({ text }) => text === dana.TIMEOUT_LINE));
});

test("a reply that is still being generated when the budget ends is spoken, then the shift times out", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const calls = playCall(t, [{ say: "slow one" }], { gate: /** @type {Promise<void>} */ (gate), maxElapsedMs: 30_000 });
  // The timers run on virtual time: the budget passes while the model is gated.
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  const call = await calls;
  assertJuryPath(call);
  assert.equal(call.session.summary().outcome, "timeout");
});

test("the turn limit is nine rounds", async (t) => {
  assert.equal(DEFAULT_MAX_TURNS, 9);
  const call = await playCall(t, Array.from({ length: 12 }, () => ({ say: "Just a moment." })));
  assertJuryPath(call);
  assert.equal(call.session.summary().outcome, "timeout");
  assert.equal(call.requests.filter((request) => !String(request.messages.at(-1).content).startsWith("[shift over]")).length, 9);
});

test("late in the call calming signals weigh more, and the mood file reads no clock", () => {
  const start = initialMood(7);
  assert.equal(applyTurn(start, ["apology"]).mood, 6);
  assert.equal(applyTurn(start, ["apology"], { late: true }).mood, 5);
  assert.equal(applyTurn(start, ["apology", "ownership"], { late: true }).mood, 5, "the limit per turn still holds");
  assert.equal(applyTurn(start, ["rude"], { late: true }).mood, 9, "bad signals are not softened");
  assert.equal(applyTurn(start, ["silence"], { late: true }).mood, 8);
  assert.equal(LATE_FROM_MS, 100_000);
  assert.equal(outcome(initialMood(7), { elapsedMs: 134_999 }), null);
  const source = readFileSync(new URL("../src/call/mood.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Date\.now|performance\.now|new Date/);
});

test("the session counts the late bonus from second 100 of the customer phase", async (t) => {
  const options = { maxElapsedMs: 1e9, silenceMs: 0, stopAfterSteps: true };
  /** The mood the customer was told for the caller's second turn. @param {Awaited<ReturnType<typeof playCall>>} call */
  const toldAtSecondTurn = (call) => /^\[mood: (\d+)\]/.exec(String(call.requests[1].messages.at(-1).content))?.[1];
  const early = await playCall(t, [{ say: "I am sorry." }, { say: "Go on." }], options);
  const late = await playCall(t, [{ silence: 105 }, { say: "I am sorry." }, { say: "Go on." }], options);
  assert.equal(toldAtSecondTurn(early), "6");
  assert.equal(toldAtSecondTurn(late), "5");
});

test("a first-time caller gets Dana, her fixed first sentence and the supervisor's greeting", async (t) => {
  const { relay } = parseTwiml(relayTwiml("agent.example.com"));
  assert.equal(relay?.attributes.welcomeGreeting, supervisor.FIRST_TIME_GREETING);
  assert.match(supervisor.FIRST_TIME_GREETING, /say: I'm sorry, let me fix this/);
  const call = await playCall(t, [{ say: "I am sorry, let me fix this." }]);
  assert.equal(call.texts[0]?.text, dana.OPENING_LINE);
  assert.equal(baseCode(call.texts[0]?.lang), dana.VOICE.language);
  assert.equal(call.requests[0].system, dana.SYSTEM_PROMPT);
});

test("both characters' prompts say how to answer the question whether they are an AI", () => {
  assert.match(supervisor.SYSTEM_PROMPT, /# If they ask whether you are an AI\nAnswer honestly and briefly/);
  assert.match(supervisor.SYSTEM_PROMPT, /AI characters in a training exercise/);
  assert.match(supervisor.SYSTEM_PROMPT, /Never claim to be a person/);
  assert.match(supervisor.SYSTEM_PROMPT, /carry on/);
  assert.match(dana.SYSTEM_PROMPT, /# If they ask whether you are an AI/);
  assert.match(dana.SYSTEM_PROMPT, /Never say that you are a human or a real person, and never deny being an AI/);
  assert.match(dana.SYSTEM_PROMPT, /training call/);
});

test("the README has a section 'Try it in 2 minutes' of at most eighty words", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = /## Try it in 2 minutes\n([\s\S]*?)\n## /.exec(readme)?.[1];
  assert.ok(section, "section missing");
  const words = section.trim().split(/\s+/).length;
  assert.ok(words <= 80, `${words} words`);
});

test("the worst case at the default budget still fits into three minutes", () => {
  // Greeting, the whole budget, her time-out line, a full sixty-word debrief and the shift code, all at the
  // estimated speaking pace. Generation time of the debrief comes on top, so the estimate must leave a margin.
  const debrief = Array.from({ length: 60 }, () => "word").join(" ");
  const total =
    estimateSpeechMs(supervisor.FIRST_TIME_GREETING) +
    DEFAULT_MAX_ELAPSED_MS +
    estimateSpeechMs(`${dana.TIMEOUT_LINE} ${debrief} ${supervisor.shiftCodeLine("1234")}`);
  // About 177 s: two seconds are left for generating the debrief.
  assert.ok(total <= 178_000, `worst case ${total} ms`);
});

test("a prompt after the time budget gets no model reply: her time-out line and the debrief follow", async (t) => {
  captureLogs(t);
  /** @type {{ fn: () => void, ms: number }[]} */
  const pending = [];
  const timers = {
    setTimeout: /** @type {typeof setTimeout} */ (/** @type {unknown} */ ((/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const entry = { fn, ms };
      pending.push(entry);
      return entry;
    })),
    clearTimeout: /** @type {typeof clearTimeout} */ (/** @type {unknown} */ ((/** @type {unknown} */ entry) => {
      const index = pending.indexOf(/** @type {any} */ (entry));
      if (index >= 0) pending.splice(index, 1);
    })),
  };
  const { client, requests } = fakeClaude([{ deltas: ["Off you go. Call again for the next shift."] }]);
  /** @type {Record<string, unknown>[]} */
  const sent = [];
  const session = new CallSession({ client, send: (message) => sent.push(message), timers, maxElapsedMs: 50_000, silenceMs: 0 });
  t.after(() => session.close());
  session.start();
  const budget = pending.find((entry) => entry.ms === 50_000);
  assert.ok(budget, "the session set a timer for the time budget");
  pending.splice(pending.indexOf(budget), 1);
  // The budget runs out while the caller is mid-sentence; the prompt arrives afterwards.
  budget.fn();
  await session.onPrompt("And another thing about your order.");
  assert.equal(session.summary().outcome, "timeout");
  assert.equal(requests.length, 1, "only the debrief reached a model");
  assert.match(String(requests[0].messages.at(-1).content), /^\[shift over\]/);
  assert.ok(sent.some((message) => message.token === dana.TIMEOUT_LINE));
});

test("a budget larger than a timer can hold sets no budget timer (the live evaluation passes MAX_SAFE_INTEGER)", async (t) => {
  captureLogs(t);
  /** @type {number[]} */
  const delays = [];
  const timers = {
    setTimeout: /** @type {typeof setTimeout} */ (/** @type {unknown} */ ((/** @type {() => void} */ _fn, /** @type {number} */ ms) => {
      delays.push(ms);
      return {};
    })),
    clearTimeout: /** @type {typeof clearTimeout} */ (/** @type {unknown} */ (() => {})),
  };
  const session = new CallSession({ client: fakeClaude([]).client, send: () => {}, timers, maxElapsedMs: Number.MAX_SAFE_INTEGER, silenceMs: 0 });
  t.after(() => session.close());
  session.start();
  assert.ok(delays.every((ms) => ms <= 2 ** 31 - 1), `timer delays ${delays.join(", ")}`);
  assert.equal(session.phase, "customer");
});
