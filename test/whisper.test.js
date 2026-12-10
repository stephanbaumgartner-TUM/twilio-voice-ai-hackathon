// @ts-check
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { CallSession, estimateSpeechMs, DEFAULT_SILENCE_MS } from "../src/call/session.js";
import * as dana from "../src/characters/customer-dana.js";
import * as supervisor from "../src/characters/supervisor.js";
import { lateDelivery } from "../src/scenarios/late-delivery.js";
import { voiceSupportsAudioTags } from "../src/voices.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { scriptedModel } from "../sim/fake-model.js";
import { validateScript } from "../sim/script.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const reply = (/** @type {string} */ signals, /** @type {string} */ spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });
const TIP = (/** @type {string} */ id) => `Psst. ${supervisor.WHISPER_TIPS[id]}`;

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
  };
}

/** The utterances sent so far: language of the first token and the text. @param {Record<string, any>[]} sent */
function utterances(sent) {
  /** @type {{ lang?: string, text: string }[]} */
  const list = [];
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
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {Partial<ConstructorParameters<typeof CallSession>[0]>} [options]
 */
function start(t, script, options = {}) {
  const logs = captureLogs(t);
  const timers = fakeTimers();
  /** @type {Record<string, any>[]} */
  const sent = [];
  const { client, requests } = fakeClaude(script);
  const session = new CallSession({ client, send: (m) => sent.push(m), timers, closingDelayMs: () => 0, ...options });
  t.after(() => session.close());
  session.start();
  return { session, timers, sent, requests, logs };
}

const SAYS = ["one", "two", "three", "four", "five", "six"];

test("two rounds in a row without a calmer customer: one tip in the supervisor's voice, no model call", async (t) => {
  const { session, sent, requests } = start(t, [reply("honest_unknown", "Okay."), reply("honest_unknown", "Well?")]);
  await session.onPrompt("one");
  assert.equal(utterances(sent).length, 2, "one round is not enough");
  await session.onPrompt("two");
  const list = utterances(sent);
  assert.deepEqual(list.at(-1), { lang: supervisor.VOICE.language, text: TIP("restated_problem") });
  assert.equal(list.at(-2)?.lang, dana.VOICE.language);
  assert.equal(requests.length, 2, "the tip is a fixed sentence");
  assert.equal(session.summary().turns, 2, "the tip is no customer turn");
});

test("a mood that went up twice gets a tip", async (t) => {
  const { session, sent } = start(t, [reply("policy_recital", "No."), reply("policy_recital", "Still no.")]);
  await session.onPrompt("one");
  await session.onPrompt("two");
  assert.equal(utterances(sent).at(-1)?.text, TIP("restated_problem"));
});

test("a round that calmed her resets the streak: no tip", async (t) => {
  const { session, sent } = start(t, [reply("honest_unknown", "a"), reply("apology", "b"), reply("honest_unknown", "c")]);
  for (const say of SAYS.slice(0, 3)) await session.onPrompt(say);
  assert.equal(utterances(sent).filter((u) => u.lang === supervisor.VOICE.language).length, 0);
});

test("at most two tips per call, a tip resets the streak, and no tip is repeated", async (t) => {
  const { session, sent, logs } = start(
    t,
    SAYS.map((say) => reply("honest_unknown", `Customer ${say}.`)),
  );
  /** @type {number[]} */
  const tipAfter = [];
  for (const [index, say] of SAYS.entries()) {
    const before = utterances(sent).filter((u) => u.lang === supervisor.VOICE.language).length;
    await session.onPrompt(say);
    if (utterances(sent).filter((u) => u.lang === supervisor.VOICE.language).length > before) tipAfter.push(index + 1);
  }
  assert.deepEqual(tipAfter, [2, 4]);
  const tips = utterances(sent).filter((u) => u.lang === supervisor.VOICE.language).map((u) => u.text);
  assert.deepEqual(tips, [TIP("restated_problem"), TIP("ownership")]);
  const events = logs.map((line) => JSON.parse(line)).filter((e) => e.event === "whisper_tip");
  assert.deepEqual(events.map((e) => e.tip), ["restated_problem", "ownership"]);
  assert.ok(events.every((e) => typeof e.callId === "string"));
  for (const line of logs) assert.ok(!line.includes("Say her problem"), "the log has no tip text");
});

test("the tip is the most important technique not yet counted and never one already given", () => {
  assert.equal(supervisor.nextWhisperTip({}, new Set()), "restated_problem");
  assert.equal(supervisor.nextWhisperTip({ restated_problem: 1 }, new Set()), "ownership");
  assert.equal(supervisor.nextWhisperTip({ restated_problem: 1, ownership: 2 }, new Set()), "concrete_step");
  assert.equal(supervisor.nextWhisperTip({}, new Set(["restated_problem"])), "ownership");
  assert.equal(supervisor.nextWhisperTip({ restated_problem: 1, ownership: 1, concrete_step: 1, empathy: 1, asked_question: 1 }, new Set()), null);
  for (const id of supervisor.WHISPER_ORDER) assert.match(supervisor.WHISPER_TIPS[id] ?? "", /^[A-Za-z ,.']+$/, "plain speech: no digits, no markdown");
});

test("whisper marker: an audio tag only for ElevenLabs v3 and v4, otherwise a spoken Psst", async (t) => {
  for (const voice of ["abcdefghij1234", "abcdefghij1234-flash_v2_5", "abcdefghij1234-turbo_v2_5-1.0_0.5_0.75"]) assert.equal(voiceSupportsAudioTags(voice), false, voice);
  for (const voice of ["abcdefghij1234-v3", "abcdefghij1234-v3_conversational", "abcdefghij1234-v4", "abcdefghij1234-v4_turbo", "abcdefghij1234-v3-0.5_0.75"]) {
    assert.equal(voiceSupportsAudioTags(voice), true, voice);
  }
  const plain = start(t, [reply("honest_unknown", "a"), reply("honest_unknown", "b")]);
  await plain.session.onPrompt("one");
  await plain.session.onPrompt("two");
  assert.match(utterances(plain.sent).at(-1)?.text ?? "", /^Psst\. /);
  const tagged = start(t, [reply("honest_unknown", "a"), reply("honest_unknown", "b")], { supervisorVoice: "abcdefghij1234-v3_conversational" });
  await tagged.session.onPrompt("one");
  await tagged.session.onPrompt("two");
  assert.equal(utterances(tagged.sent).at(-1)?.text, `[whispering] ${supervisor.WHISPER_TIPS.restated_problem}`);
});

test("the customer never hears the tip: it is in no model request", async (t) => {
  const { session, requests } = start(t, [reply("honest_unknown", "a"), reply("honest_unknown", "b"), reply("honest_unknown", "c")]);
  await session.onPrompt("one");
  await session.onPrompt("two");
  await session.onPrompt("three");
  const text = JSON.stringify(requests);
  for (const tip of Object.values(supervisor.WHISPER_TIPS)) assert.ok(!text.includes(tip), "no tip text in any history");
  assert.ok(!text.includes("Psst"));
  // Her history only grows and still alternates.
  requests.forEach((request, index) => {
    request.messages.forEach((/** @type {{ role: string }} */ message, /** @type {number} */ i) => assert.equal(message.role, i % 2 === 0 ? "user" : "assistant"));
    if (index > 0) assert.deepEqual(request.messages.slice(0, requests[index - 1].messages.length), requests[index - 1].messages);
  });
});

test("the silence timer starts after the reply and the tip have played", async (t) => {
  const { session, timers, sent } = start(t, [reply("honest_unknown", "Okay."), reply("honest_unknown", "Well?")]);
  await session.onPrompt("one");
  await session.onPrompt("two");
  const wait = estimateSpeechMs(`Well? ${TIP("restated_problem")}`) + DEFAULT_SILENCE_MS;
  assert.ok(wait > estimateSpeechMs("Well?") + DEFAULT_SILENCE_MS);
  timers.advance(wait - 1);
  assert.equal(utterances(sent).length, 4, "no nudge yet");
  timers.advance(1);
  assert.equal(utterances(sent).at(-1)?.text, dana.SILENCE_LINES[0]);
});

test("no tip when the shift ends with that round, nor in the debrief", async (t) => {
  const { session, sent } = start(t, [reply("rude", "What?"), reply("rude", "I am done."), { deltas: ["Tough one. Call again."] }]);
  await session.onPrompt("one");
  await session.onPrompt("two");
  assert.equal(session.phase === "ended" || session.phase === "debrief", true);
  const texts = utterances(sent).map((u) => u.text);
  assert.ok(!texts.some((text) => text.includes("Psst")), "no tip around the walk-out");
});

test("no tip once the time budget is over", async (t) => {
  let clock = 0;
  const { session, sent } = start(t, [reply("honest_unknown", "a"), reply("honest_unknown", "b"), { deltas: ["Time. Call again."] }], { now: () => clock, maxElapsedMs: 100_000 });
  await session.onPrompt("one");
  clock = 200_000;
  await session.onPrompt("two");
  assert.ok(!utterances(sent).some((u) => u.text.includes("Psst")));
});

test("simulator script rules-lawyer: exactly one tip, in the supervisor's voice, after the second unsuccessful round", async (t) => {
  captureLogs(t);
  const steps = validateScript(JSON.parse(readFileSync(new URL("../sim/scripts/rules-lawyer.json", import.meta.url), "utf8")));
  const app = buildApp({ client: /** @type {any} */ (scriptedModel({ firstDeltaMs: 1, deltaMs: 1 })) });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const call = new SimulatedCall({ baseUrl });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted(); // the customer's opening line
  const heard = [];
  for (const step of steps) {
    if (!("say" in step)) continue;
    const answer = await call.say(step.say);
    heard.push(answer);
    if (heard.length === 2) heard.push(await call.nextUnprompted());
  }
  await tick();
  assert.equal(heard.length, 4);
  assert.deepEqual(heard.map((h) => h.lang), ["en-US", "en-US", "en-GB", "en-US"]);
  assert.equal(heard[2].text, TIP("restated_problem"));
  assert.equal(heard.filter((h) => h.lang === "en-GB").length, 1);
});

test("a barge-in over her reply after a tip still reaches the customer: her reply is cut and the next round counts `interrupted`", async (t) => {
  const { session, sent, requests } = start(t, [reply("honest_unknown", "Okay."), reply("honest_unknown", "Well? Hello there."), reply("honest_unknown", "Fine."), reply("honest_unknown", "Yes.")]);
  await session.onPrompt("one");
  await session.onPrompt("two");
  assert.equal(utterances(sent).at(-1)?.text, TIP("restated_problem"));
  session.onInterrupt("Well? Hello");
  await session.onPrompt("three");
  assert.deepEqual(requests[2].messages.slice(-2).map((/** @type {{ content: unknown }} */ m) => m.content), ["[signals: honest_unknown]\nWell? Hello", "[mood: 7]\nthree"]);
  await session.onPrompt("four");
  assert.equal(requests[3].messages.at(-1).content, "[mood: 8]\nfour", "`interrupted` was counted for the round after it");
});

test("a barge-in over the tip only changes nothing: no `interrupted`, her history stays as it is", async (t) => {
  const { session, requests } = start(t, [reply("honest_unknown", "Okay."), reply("honest_unknown", "Well? Hello there."), reply("honest_unknown", "Fine.")]);
  await session.onPrompt("one");
  await session.onPrompt("two");
  session.onInterrupt("Psst. Say her");
  await session.onPrompt("three");
  const content = requests[2].messages.at(-2).content;
  assert.equal(typeof content === "string" ? content : content[0].text, "[signals: honest_unknown]\nWell? Hello there.");
  assert.equal(requests[2].messages.at(-1).content, "[mood: 7]\nthree");
});

test("no tip after an interruption during the reply that is being generated", async (t) => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { session, sent } = start(t, [reply("honest_unknown", "Okay."), { deltas: ["[signals: honest_unknown]\n", "Well?"], gate: /** @type {Promise<void>} */ (gate) }]);
  await session.onPrompt("one");
  const second = session.onPrompt("two");
  await tick();
  await tick();
  session.onInterrupt("We");
  release();
  await second;
  assert.ok(!utterances(sent).some((u) => u.text.includes("Psst")), "no tip");
});

test("no tip for a caller whose customer is already calm enough to resolve the shift", async (t) => {
  const { session, sent } = start(t, [reply("honest_unknown", "a"), reply("honest_unknown", "b"), reply("honest_unknown", "c")], { scenario: { ...lateDelivery, startMood: 2 } });
  await session.onPrompt("one");
  await session.onPrompt("two");
  await session.onPrompt("three");
  assert.ok(!utterances(sent).some((u) => u.text.includes("Psst")));
});
