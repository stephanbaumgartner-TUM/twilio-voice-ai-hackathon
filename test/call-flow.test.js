// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { CallSession, estimateSpeechMs } from "../src/call/session.js";
import * as dana from "../src/characters/customer-dana.js";
import * as june from "../src/characters/customer-june.js";
import * as walter from "../src/characters/customer-walter.js";
import * as supervisor from "../src/characters/supervisor.js";
import { GROUNDING_RULE, RUDE_CALLER } from "../src/call/debrief.js";
import { relayTwiml } from "../src/twiml.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { parseTwiml } from "../sim/twiml.js";
import { baseCode } from "./band-codes.js";
import { fakeClaude } from "./fake-claude.js";
import { captureLogs } from "./capture-logs.js";

/** A customer reply: the stage line, then what she says out loud. @param {string} signals @param {string} spoken */
const reply = (signals, spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });

/**
 * An app with a scripted model and a session that does not wait for playback.
 *
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {{ now?: () => number, timers?: ConstructorParameters<typeof CallSession>[0]["timers"] }} [options]
 */
async function startApp(t, script, { now, timers } = {}) {
  captureLogs(t);
  const { client, requests } = fakeClaude(script);
  const app = buildApp({ client, session: { closingDelayMs: () => 0, ...(now && { now }), ...(timers && { timers }) } });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const call = new SimulatedCall({ baseUrl });
  t.after(() => call.hangup());
  await call.setup();
  return { call, requests };
}

/**
 * Timers for a call whose silence has to be waited for: a timer of one to sixty seconds (the silence timer) is held
 * back until `fireAll()` runs it, the others (the call's duration limits, which are minutes) are real but never keep the process alive. `clearTimeout` works on both.
 */
function heldTimers() {
  /** @type {Map<object, () => void>} */
  const held = new Map();
  return {
    timers: /** @type {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} */ (
      /** @type {unknown} */ ({
        setTimeout: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
          if (ms < 1000 || ms > 60_000) return setTimeout(fn, ms).unref();
          const handle = {};
          held.set(handle, fn);
          return handle;
        },
        clearTimeout: (/** @type {any} */ handle) => {
          if (!held.delete(handle)) clearTimeout(handle);
        },
      })
    ),
    /** Waits until a timer is held, then runs every held timer once, as if their time had come. */
    async fireAll() {
      for (let spins = 0; held.size === 0; spins++) {
        assert.ok(spins < 1000, "no timer was started");
        await new Promise((resolve) => setImmediate(resolve));
      }
      for (const [handle, fn] of [...held]) {
        held.delete(handle);
        fn();
      }
    },
  };
}

/** The utterances of a call as the phone would play them: voice and text, in order. @param {SimulatedCall} call */
function utterances(call) {
  /** @type {{ lang: string | undefined, text: string }[]} */
  const played = [];
  /** @type {{ lang: string | undefined, text: string } | null} */
  let current = null;
  for (const message of call.received) {
    if (message.type !== "text") continue;
    current ??= { lang: message.lang, text: "" };
    current.text += message.token;
    if (message.last) {
      played.push(current);
      current = null;
    }
  }
  return played;
}

/** @param {{ role: string }[]} messages */
function assertAlternates(messages) {
  messages.forEach((message, index) => {
    assert.equal(message.role, index % 2 === 0 ? "user" : "assistant", `message ${index} has the wrong role`);
  });
}

test("a shift that is resolved: greeting, three customer turns, debrief, end, in the right voices", async (t) => {
  const { call, requests } = await startApp(t, [
    reply("apology, restated_problem", "Okay. So you know it is nine days late."),
    reply("ownership", "Fine. And you will chase it yourself?"),
    reply("concrete_step", "Right. Thank you. That actually helps."),
    { deltas: ["Nice work ", "owning it. ", "Call again for the next shift."] },
  ]);

  assert.equal((await call.nextUnprompted()).text, dana.OPENING_LINE);
  const first = await call.say("I am sorry, your parcel is nine days late.");
  const second = await call.say("I will sort this out for you personally.");
  const third = await call.say("I am sending a replacement today by express.");
  assert.deepEqual(
    [first, second, third].map((r) => [baseCode(r.lang), r.text]),
    [
      ["en-US", "Okay. So you know it is nine days late."],
      ["en-US", "Fine. And you will chase it yourself?"],
      ["en-US", "Right. Thank you. That actually helps."],
    ],
  );

  // Her last reply may end on a question, so a fixed line closes her side before the debrief.
  const thanks = await call.nextUnprompted();
  assert.deepEqual([baseCode(thanks.lang), thanks.text], ["en-US", dana.RESOLVED_LINE]);
  const closing = await call.nextUnprompted();
  assert.equal(closing.lang, "en-GB");
  assert.equal(closing.text, "Nice work owning it. Call again for the next shift.");
  // The shift code is a fixed sentence after her debrief, in her voice.
  const codeLine = await call.nextUnprompted();
  assert.equal(codeLine.lang, "en-GB");
  assert.match(codeLine.text, /^Your shift code is \w+, \w+, \w+, \w+\.$/);
  await call.closed;

  // Voices in the order they were heard, then the end.
  assert.deepEqual(
    utterances(call).map(({ lang }) => baseCode(lang)),
    ["en-US", "en-US", "en-US", "en-US", "en-US", "en-GB", "en-GB"],
  );
  assert.equal(call.received.at(-1).type, "end");
  assert.deepEqual(call.ended, { by: "server" });
  assert.deepEqual(call.protocolErrors, []);
  assert.deepEqual(call.warnings, []);

  // The supervisor got the numbers of the shift, not a transcript.
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[3].messages, [
    {
      role: "user",
      content: [
        "[shift over]",
        "outcome: resolved",
        "mood: 7 at start, 1 at end",
        "mood curve: 5, 3, 1",
        "signals: apology 1, restated_problem 1, ownership 1, concrete_step 1",
        "replies: 3",
        "best moment: reply 1, mood 7 to 5, signals: apology, restated_problem",
        "worst moment: none",
        "techniques never used: empathy, asked_question",
        "techniques that counted: apology, restated_problem, ownership, concrete_step",
        GROUNDING_RULE,
        "customer: Dana",
      ].join("\n"),
    },
  ]);
  assert.equal(requests[3].max_tokens, supervisor.SUPERVISOR_MAX_TOKENS);
});

test("the stage line is in no token that is sent", async (t) => {
  const { call } = await startApp(t, [
    reply("apology, restated_problem", "Okay."),
    // The stage line arrives in pieces, in the middle of a token boundary.
    { deltas: ["[sig", "nals: owner", "ship]", "\nFine.", " Go on."] },
    reply("concrete_step", "Good."),
    { deltas: ["Well done."] },
  ]);
  await call.nextUnprompted();
  await call.say("one");
  await call.say("two");
  await call.say("three");
  await call.nextUnprompted();
  await call.closed;

  const tokens = call.received.filter((message) => message.type === "text").map((message) => message.token);
  assert.ok(tokens.length > 4);
  for (const token of tokens) assert.doesNotMatch(token, /signals|\[|\]/, `a token carries the stage line: ${token}`);
  assert.equal(utterances(call)[2]?.text, "Fine. Go on.");
});

test("a reply that is only a stage line, closed or not, gets her no-answer line instead of silence", async (t) => {
  const { call } = await startApp(t, [{ deltas: ["[signals: apology]\n"] }, { deltas: ["[signals: empa"] }, reply("honest_unknown", "Fine.")]);
  await call.nextUnprompted();
  // Before the fix nothing was ever said: the caller waited for words that did not come.
  const first = await call.say("one", { timeoutMs: 2000 });
  assert.equal(first.text, dana.NO_ANSWER_LINE);
  assert.equal(baseCode(first.lang), dana.VOICE.language);
  const second = await call.say("two", { timeoutMs: 2000 });
  assert.equal(second.text, dana.NO_ANSWER_LINE);
  assert.equal((await call.say("three", { timeoutMs: 2000 })).text, "Fine.");
});

test("a reply that fails while its stage line is still open gets her error line, not silence", async (t) => {
  const { call } = await startApp(t, [{ deltas: ["[signals: empa"], error: new Error("stream broke") }, { deltas: ["[sig"] }]);
  await call.nextUnprompted();
  assert.equal((await call.say("one", { timeoutMs: 2000 })).text, dana.ERROR_LINE);
  // Only the start of an opening, then the stream ends: the start is not read aloud.
  assert.equal((await call.say("two", { timeoutMs: 2000 })).text, dana.NO_ANSWER_LINE);
});

test("both histories stay valid and no system prompt changes during the call", async (t) => {
  const { call, requests } = await startApp(t, [
    reply("apology", "One."),
    reply("ownership", "Two."),
    reply("concrete_step, restated_problem", "Three."),
    { deltas: ["Closing."] },
  ]);
  await call.nextUnprompted();
  await call.say("one");
  await call.say("two");
  await call.say("three");
  await call.nextUnprompted();
  await call.closed;

  assert.equal(requests.length, 4);
  const customerRequests = requests.slice(0, 3);
  const [debrief] = requests.slice(3);
  for (const request of customerRequests) {
    assert.equal(request.system, dana.SYSTEM_PROMPT);
    assert.deepEqual(request.tools, undefined);
  }
  assert.equal(debrief.system, supervisor.SYSTEM_PROMPT);
  assert.notEqual(debrief.system, customerRequests[0].system);

  for (const request of requests) {
    assertAlternates(request.messages);
    assert.equal(request.messages.at(-1).role, "user");
  }
  // The customer's history only grows: every request starts with the previous one.
  customerRequests.reduce((previous, request) => {
    assert.deepEqual(request.messages.slice(0, previous.messages.length), previous.messages);
    return request;
  });
  assert.deepEqual(customerRequests[0].messages.slice(0, 2), dana.seed());
  assert.equal(customerRequests[2].messages.at(-1).content, "[mood: 4]\nthree");
  // The supervisor's history is her own.
  assert.equal(debrief.messages.length, 1);
});

test("a customer who reaches mood ten walks out: her line, then the debrief", async (t) => {
  // One reply moves the mood by two at most (seven to nine); the caller's silence afterwards makes it ten.
  // The silence timer is held back and fired by hand instead of waited for.
  const { timers, fireAll } = heldTimers();
  const { call, requests } = await startApp(t, [reply("rude, blamed_customer", "That is it."), { deltas: ["Rough one."] }], { timers });
  await call.nextUnprompted();
  const answer = await call.say("This is your own fault, idiot.");
  assert.equal(answer.text, "That is it.");
  await fireAll();

  assert.equal((await call.nextUnprompted()).text, dana.WALK_OUT_LINE);
  const closing = await call.nextUnprompted();
  assert.equal(closing.lang, "en-GB");
  await call.nextUnprompted();
  await call.closed;

  assert.deepEqual(
    utterances(call).map(({ lang }) => baseCode(lang)),
    ["en-US", "en-US", "en-US", "en-GB", "en-GB"],
  );
  assert.equal(requests.length, 2, "the walk-out line is no model call");
  assert.match(requests[1].messages[0].content, /outcome: walked_out/);
  assert.match(requests[1].messages[0].content, /mood: 7 at start, 10 at end/);
  assert.deepEqual(call.ended, { by: "server" });
});

test("a customer who walks out: the debrief request names the worst round and its signal", async (t) => {
  const { call, requests } = await startApp(t, [
    reply("told_to_calm_down", "Do not tell me to calm down."),
    reply("apology", "Hmm. Still not good."),
    reply("rude, blamed_customer", "That is it. I am done."),
    { deltas: ["Rough one. Call again."] },
  ]);
  await call.nextUnprompted();
  await call.say("Please calm down.");
  await call.say("Sorry about that.");
  await call.say("It is your own fault.");
  assert.equal((await call.nextUnprompted()).text, dana.WALK_OUT_LINE);
  await call.nextUnprompted();
  await call.closed;
  assert.equal(
    requests[3].messages[0].content,
    [
      "[shift over]",
      "outcome: walked_out",
      "mood: 7 at start, 10 at end",
      "mood curve: 9, 8, 10",
      "signals: told_to_calm_down 1, apology 1, blamed_customer 1, rude 1",
      "replies: 3",
      "best moment: reply 2, mood 9 to 8, signals: apology",
      "worst moment: reply 1, mood 7 to 9, signals: told_to_calm_down",
      "techniques never used: empathy, asked_question, restated_problem, ownership, concrete_step",
      "techniques that counted: apology",
      GROUNDING_RULE,
      RUDE_CALLER,
      "customer: Dana",
    ].join("\n"),
  );
  assert.equal(requests[3].max_tokens, supervisor.SUPERVISOR_MAX_TOKENS);
});

test("a shift that runs out of time ends with her time-out line and the debrief", async (t) => {
  let clock = 1_000_000;
  const { call, requests } = await startApp(t, [reply("empathy", "Hmm."), { deltas: ["Time ran out."] }], { now: () => clock });
  await call.nextUnprompted();
  clock += 200_000;
  await call.say("Let me think about that.");

  assert.equal((await call.nextUnprompted()).text, dana.TIMEOUT_LINE);
  assert.equal((await call.nextUnprompted()).lang, "en-GB");
  await call.closed;
  assert.match(requests[1].messages[0].content, /outcome: timeout/);
  assert.match(requests[1].messages[0].content, /replies: 1\nbest moment: reply 1, mood 7 to 5, signals: empathy\nworst moment: none\n/);
  assert.deepEqual(call.ended, { by: "server" });
});

test("the evaluation is exposed after the debrief starts, as numbers and signal names only", async (t) => {
  captureLogs(t);
  const { client } = fakeClaude([
    reply("apology, restated_problem", "Okay."),
    reply("ownership", "Fine, thanks."),
    reply("concrete_step", "Good."),
    { deltas: ["Nice."] },
  ]);
  const session = new CallSession({ client, send: () => {}, closingDelayMs: () => 0 });
  t.after(() => session.close());
  session.start();
  /** @type {() => import("../src/call/debrief.js").Evaluation | null} */
  const evaluationNow = () => session.evaluation;
  assert.equal(evaluationNow(), null);
  await session.onPrompt("Sorry, this is a secret sentence about the plant.");
  assert.equal(evaluationNow(), null, "the shift is still going");
  await session.onPrompt("I will sort it out for you personally.");
  await session.onPrompt("I am sending a new one today.");
  const evaluation = evaluationNow();
  assert.equal(evaluation?.outcome, "resolved");
  assert.equal(evaluation?.bestRound?.round, 1);
  assert.deepEqual(evaluation?.bestRound?.signals, ["apology", "restated_problem"]);
  assert.doesNotMatch(JSON.stringify(evaluation), /secret|plant/);
});

/**
 * A session without a socket, for the timing and routing rules.
 *
 * @param {import("node:test").TestContext} t The session is closed when the test ends, so no timer outlives it.
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {Partial<ConstructorParameters<typeof CallSession>[0]>} [options]
 */
function bareSession(t, script, options = {}) {
  const { client, requests } = fakeClaude(script);
  /** @type {Record<string, any>[]} */
  const sent = [];
  const session = new CallSession({ client, send: (message) => sent.push(message), closingDelayMs: () => 0, ...options });
  t.after(() => session.close());
  return { session, requests, sent };
}

test("prompts before the customer is put through reach no model", async (t) => {
  captureLogs(t);
  const { session, requests, sent } = bareSession(t, []);
  await session.onPrompt("hello?");
  session.onInterrupt("whatever");
  assert.equal(session.phase, "briefing");
  assert.equal(requests.length, 0);
  assert.deepEqual(sent, []);
});

test("`end` waits for the closing to play, and prompts during the debrief are ignored", async (t) => {
  captureLogs(t);
  /** @type {string[]} */
  const delayed = [];
  const { session, requests, sent } = bareSession(t, [reply("honest_unknown", "Thanks."), { deltas: ["Good ", "job."] }], {
    maxElapsedMs: 0, // the first turn ends the shift
    closingDelayMs: (text) => {
      delayed.push(text);
      return 40;
    },
  });
  session.start();
  await session.onPrompt("I will fix it.");
  assert.equal(session.phase, "debrief");
  // Her last line plays before the debrief, so `end` waits for both.
  assert.deepEqual(delayed, [`${dana.TIMEOUT_LINE} Good job.`]);
  assert.equal(sent.filter((message) => message.token === dana.TIMEOUT_LINE).length, 1);
  assert.ok(!sent.some((message) => message.type === "end"), "`end` must not come before the closing has played");

  await session.onPrompt("wait, one more thing");
  assert.equal(requests.length, 2, "nothing reaches a model after the debrief started");

  for (let waited = 0; !sent.some((message) => message.type === "end") && waited < 1000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(session.phase, "ended");
  assert.deepEqual(sent.at(-1), { type: "end" });
});

test("closing the session before the delay is over sends no `end`", async (t) => {
  captureLogs(t);
  const { session, sent } = bareSession(t, [reply("honest_unknown", "Thanks."), { deltas: ["Bye."] }], {
    maxElapsedMs: 0,
    closingDelayMs: () => 20,
  });
  session.start();
  await session.onPrompt("done");
  session.close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(!sent.some((message) => message.type === "end"));
});

test("an interruption goes to the customer, cuts her reply to what was heard and counts against the caller", async (t) => {
  captureLogs(t);
  const { session, requests } = bareSession(t, [
    reply("honest_unknown", "Hello there friend."),
    reply("honest_unknown", "Still here."),
    reply("honest_unknown", "Yes."),
  ]);
  session.start();
  await session.onPrompt("one");
  session.onInterrupt("Hello ");
  await session.onPrompt("two");
  await session.onPrompt("three");

  assert.deepEqual(requests[1].messages.slice(2), [
    { role: "user", content: "[mood: 7]\none" },
    { role: "assistant", content: "[signals: honest_unknown]\nHello " },
    { role: "user", content: "[mood: 7]\ntwo" },
  ]);
  // `interrupted` counted for the turn after it: seven, then eight.
  assert.equal(requests[2].messages.at(-1).content, "[mood: 8]\nthree");
});

test("the time to play a text is estimated from its length, with a ceiling", () => {
  assert.equal(estimateSpeechMs(""), 1500);
  assert.equal(estimateSpeechMs("one two three four"), 1500 + 4 * 400);
  assert.equal(estimateSpeechMs("word ".repeat(1000)), 30_000);
});

test("the TwiML has a voice per character, keeps recognition on one language and hangs up afterwards", () => {
  const xml = relayTwiml("agent.example.com");
  const { relay, verbs } = parseTwiml(xml);
  assert.ok(relay);
  assert.deepEqual(
    relay.languages.map((language) => language.code).filter((code) => baseCode(code) === code),
    [supervisor.VOICE.language, dana.VOICE.language, walter.VOICE.language, june.VOICE.language],
  );
  const codes = relay.languages.map((language) => language.code);
  assert.equal(new Set(codes).size, codes.length, "every character needs a language code of its own");
  assert.equal(relay.attributes.transcriptionLanguage, "en-US");
  assert.equal(relay.attributes.ttsLanguage, supervisor.VOICE.language);
  // Empty settings are left out, so Twilio's defaults apply.
  assert.doesNotMatch(xml, /=""/);
  assert.deepEqual(verbs, ["Connect", "Hangup"]);
  assert.ok(xml.indexOf("</Connect><Hangup/>") > xml.indexOf("</ConversationRelay>"));
});

test("after an interruption in the middle of a reply, the next reply gets its own voice and its stage line stays hidden", async (t) => {
  captureLogs(t);
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { session, sent } = bareSession(t, [
    { deltas: ["[signals: none]\n", "Hello ", "there"], gate },
    reply("apology", "Fine."),
  ]);
  session.start();
  const first = session.onPrompt("one");
  while (!sent.some((message) => message.token === "Hello ")) await new Promise((resolve) => setImmediate(resolve));
  session.onInterrupt("Hello ");
  await session.onPrompt("two");
  release();
  await first;

  const tokens = sent.filter((message) => message.type === "text");
  assert.ok(tokens.every((message) => !String(message.token).includes("[signals")), JSON.stringify(tokens));
  const fine = tokens.find((message) => message.token === "Fine.");
  assert.equal(baseCode(fine?.lang), dana.VOICE.language);
});

test("a caller who only says okay: from the second empty turn the server counts no_progress, the mood climbs and she walks out", async (t) => {
  captureLogs(t);
  const { session, sent } = bareSession(t, [
    reply("none", "Okay what?"),
    reply("none", "Are you there?"),
    reply("none", "Hello?"),
    reply("none", "Right."),
    { deltas: ["Rough one. Call again."] },
  ]);
  session.start();
  await session.onPrompt("okay");
  await session.onPrompt("yeah");
  await session.onPrompt("I don't know");
  await session.onPrompt("okay");
  assert.equal(session.phase, "debrief");
  assert.ok(sent.some((message) => message.token === dana.WALK_OUT_LINE));
  const evaluation = session.evaluation;
  assert.deepEqual(evaluation?.moodCurve, [7, 8, 9, 10]);
  assert.deepEqual(evaluation?.signals, { no_progress: 3 });
  assert.equal(evaluation?.outcome, "walked_out");
});

test("a reported signal that counts nothing is an empty turn; a reply without a stage line is none", async (t) => {
  captureLogs(t);
  const { session, requests } = bareSession(t, [
    reply("apology", "Hm."),
    reply("apology", "Hm."),
    reply("apology", "Hm."),
    reply("apology", "Hm."),
    { deltas: ["No stage line."] },
    { deltas: ["No stage line."] },
    reply("none", "And?"),
  ]);
  session.start();
  for (let i = 0; i < 8; i++) await session.onPrompt("Sorry.");
  const notes = requests.map((request) => String(request.messages.at(-1).content).split("\n")[0]);
  // Two apologies count (six, five); the third counts nothing and is free; the fourth is the second empty turn in a
  // row (six). Replies without a stage line neither move the mood nor break the run, so the next empty turn costs too.
  assert.deepEqual(notes, ["[mood: 7]", "[mood: 6]", "[mood: 5]", "[mood: 5]", "[mood: 6]", "[mood: 6]", "[mood: 6]", "[mood: 7]"]);
});

test("a turn with a signal is not no_progress; a single empty turn is free, the next one in a row is not", async (t) => {
  captureLogs(t);
  const { session, requests } = bareSession(t, [
    reply("empathy", "Hm."),
    reply("none", "Well."),
    reply("empathy", "Fine."),
    reply("none", "And?"),
    reply("none", "Hello?"),
  ]);
  session.start();
  for (const line of ["I understand.", "okay", "That sounds awful.", "okay", "okay", "okay"]) await session.onPrompt(line);
  const notes = requests.map((request) => String(request.messages.at(-1).content).split("\n")[0]);
  // Seven; empathy six; a single okay is free; empathy five; okay free; the second okay in a row adds one.
  assert.deepEqual(notes, ["[mood: 7]", "[mood: 6]", "[mood: 6]", "[mood: 5]", "[mood: 5]", "[mood: 6]"]);
});
