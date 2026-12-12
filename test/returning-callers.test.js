// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { CallSession } from "../src/call/session.js";
import { selectCustomer } from "../src/call/levels.js";
import { CUSTOMERS, createCallPlanner, firstTimePlan } from "../src/call/plan.js";
import { asksToBeForgotten } from "../src/call/forget.js";
import { customerCharacter, danaCharacter } from "../src/characters/index.js";
import * as dana from "../src/characters/customer-dana.js";
import * as june from "../src/characters/customer-june.js";
import * as walter from "../src/characters/customer-walter.js";
import * as supervisor from "../src/characters/supervisor.js";
import { callerKey } from "../src/log.js";
import { createInMemoryStore } from "../src/memory/store.js";
import { lateDelivery } from "../src/scenarios/late-delivery.js";
import { relayTwiml } from "../src/twiml.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { parseTwiml } from "../sim/twiml.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";
import { baseCode } from "./band-codes.js";

const NUMBER = "+15555550177";
const MARKER = "zebra-marker-7741";

/** @param {string} signals @param {string} spoken */
const reply = (signals, spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });

/** A resolved shift in three rounds, then the debrief. */
const resolvedScript = () => [
  reply("apology, restated_problem", "Okay. So you know it is nine days late."),
  reply("ownership", "Fine. And you will chase it yourself?"),
  reply("concrete_step", "Right. Thank you. That actually helps."),
  { deltas: ["Nice work owning it. ", "Call again for the next shift."] },
];

/** @param {import("node:test").TestContext} t @param {Parameters<typeof fakeClaude>[0]} script @param {{ closingDelayMs?: number }} [options] */
async function startApp(t, script, { closingDelayMs = 0 } = {}) {
  const logs = captureLogs(t, "debug");
  const { client, requests } = fakeClaude(script);
  const memory = createInMemoryStore();
  const app = buildApp({ client, memory, session: { closingDelayMs: () => closingDelayMs, silenceMs: 0 } });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  /** @param {string} [from] */
  const newCall = (from = NUMBER) => {
    const call = new SimulatedCall({ baseUrl, from });
    t.after(() => call.hangup());
    return call;
  };
  return { memory, requests, logs, newCall };
}

/** Plays a resolved shift up to and including the shift code. @param {SimulatedCall} call */
async function playUntilCode(call) {
  await call.say(`I am sorry, ${MARKER}, your parcel is late.`);
  await call.say("I will sort this out for you personally.");
  await call.say("I am sending a replacement today by express.");
  await call.nextUnprompted(); // the customer's closing line
  await call.nextUnprompted(); // the debrief
  return call.nextUnprompted(); // the shift code
}

/** The greeting the TwiML of a call carried. @param {SimulatedCall} call */
async function greetingOf(call) {
  const { welcomeGreeting } = await call.setup();
  return welcomeGreeting;
}

/** @param {import("../src/memory/store.js").MemoryStore} memory */
const stored = (memory) => memory.getCaller(callerKey(NUMBER));

// -- levels ------------------------------------------------------------------------------------------------------

const FAKE = [
  { scenario: "one", level: 1 },
  { scenario: "two", level: 2 },
  { scenario: "three", level: 3 },
];
/** @param {...[string, string]} shifts Newest first. */
const history = (...shifts) => ({ recent: shifts.map(([scenario, outcome]) => ({ scenario, outcome })) });

test("the first shift is customer one, and so is a caller the store knows nothing about", () => {
  assert.equal(selectCustomer(FAKE, null).level, 1);
  assert.equal(selectCustomer(FAKE, history()).level, 1);
});

test("after a resolved shift the next customer that is not resolved yet comes", () => {
  assert.equal(selectCustomer(FAKE, history(["one", "resolved"])).level, 2);
  assert.equal(selectCustomer(FAKE, history(["two", "resolved"], ["one", "resolved"])).level, 3);
});

test("a customer that was not resolved comes again", () => {
  assert.equal(selectCustomer(FAKE, history(["one", "walked_out"])).level, 1);
  assert.equal(selectCustomer(FAKE, history(["two", "timeout"], ["one", "resolved"])).level, 2);
  // Resolved once, failed later: she counts as resolved, so the next one is not skipped.
  assert.equal(selectCustomer(FAKE, history(["one", "walked_out"], ["one", "resolved"])).level, 2);
});

test("a caller who resolved everyone meets the last customer they failed, else the last of the list", () => {
  const all = [["one", "resolved"], ["two", "resolved"], ["three", "resolved"]];
  assert.equal(selectCustomer(FAKE, history(...(/** @type {[string, string][]} */ (all)))).level, 3);
  assert.equal(selectCustomer(FAKE, history(["three", "resolved"], ["two", "timeout"], ["two", "resolved"], ["one", "resolved"])).level, 2);
  assert.equal(selectCustomer(FAKE, history(["three", "resolved"], ["one", "walked_out"], ["two", "resolved"], ["one", "resolved"])).level, 1);
});

test("the real list of customers: Dana first, Walter on the second shift, June on the third", () => {
  assert.deepEqual(
    CUSTOMERS.map(({ scenario, level, name }) => [scenario, level, name]),
    [
      ["late-delivery", 1, dana.NAME],
      ["double-charge", 2, walter.NAME],
      ["wrong-plant", 3, june.NAME],
    ],
  );
  assert.deepEqual(selectCustomer(CUSTOMERS, null), CUSTOMERS[0]);
  assert.equal(selectCustomer(CUSTOMERS, history(["late-delivery", "resolved"])).name, walter.NAME);
  assert.equal(selectCustomer(CUSTOMERS, history(["double-charge", "resolved"], ["late-delivery", "resolved"])).name, june.NAME);
  // Not resolved: the same customer comes again.
  assert.equal(selectCustomer(CUSTOMERS, history(["late-delivery", "walked_out"])).name, dana.NAME);
  assert.equal(selectCustomer(CUSTOMERS, history(["double-charge", "timeout"], ["late-delivery", "resolved"])).name, walter.NAME);
  // Everyone resolved: the last customer.
  assert.equal(selectCustomer(CUSTOMERS, history(["wrong-plant", "resolved"], ["double-charge", "resolved"], ["late-delivery", "resolved"])).name, june.NAME);
  assert.throws(() => selectCustomer([], null));
});

// -- the plan and the characters ---------------------------------------------------------------------------------

test("tip ids are keys of the tip lines, whatever the evaluation", () => {
  const base = { outcome: "timeout", startMood: 7, endMood: 8, moodCurve: [], rounds: 0, signals: {}, bestRound: null };
  const round = (/** @type {string[]} */ signals) => ({ round: 1, moodBefore: 7, moodAfter: 9, change: 2, signals, silence: false });
  const ids = [
    supervisor.tipIdFor(/** @type {any} */ ({ ...base, worstRound: round(["policy_recital"]), missingTechniques: [] })),
    supervisor.tipIdFor(/** @type {any} */ ({ ...base, worstRound: round(["silence"]), missingTechniques: [] })),
    supervisor.tipIdFor(/** @type {any} */ ({ ...base, worstRound: null, missingTechniques: ["ownership"] })),
    supervisor.tipIdFor(/** @type {any} */ ({ ...base, worstRound: null, missingTechniques: [] })),
  ];
  assert.deepEqual(ids, ["avoid-policy_recital", "avoid-silence", "try-ownership", "clean-shift"]);
  for (const id of ids) assert.ok(id in supervisor.TIP_LINES);
});

test("Dana's prompt and opening line refer to the last result, and the prompt is otherwise the same", () => {
  assert.equal(dana.systemPrompt(null), dana.SYSTEM_PROMPT);
  assert.equal(dana.openingLine(null), dana.OPENING_LINE);
  for (const previous of /** @type {const} */ (["resolved", "walked_out", "timeout"])) {
    const prompt = dana.systemPrompt(previous);
    assert.ok(prompt.includes(dana.LAST_TIME_NOTES[previous]));
    assert.equal(prompt.replace(`# Last time\n${dana.LAST_TIME_NOTES[previous]}\n\n`, ""), dana.SYSTEM_PROMPT);
    assert.notEqual(dana.openingLine(previous), dana.OPENING_LINE);
    assert.equal(dana.seed(dana.START_MOOD, dana.openingLine(previous))[1]?.content, `[signals: none]\n${dana.openingLine(previous)}`);
    assert.deepEqual(danaCharacter(lateDelivery, previous).seed, dana.seed(dana.START_MOOD, dana.openingLine(previous)));
    assert.equal(danaCharacter(lateDelivery, previous).system, prompt);
  }
});

test("the planner treats a caller without a number, an unknown caller and a failing store as a first-time caller", async () => {
  const memory = createInMemoryStore();
  const key = callerKey(NUMBER);
  await memory.recordShift(key, { scenario: "late-delivery", outcome: "walked_out", level: 1, startMood: 7, endMood: 10, signals: {}, tip: "avoid-rude" });
  const planner = createCallPlanner({ memory, timeoutMs: 30 });
  assert.equal((await planner.prepare("CA1", NUMBER)).previous, "walked_out");
  assert.equal((await planner.prepare("CA2", "")).greeting, supervisor.FIRST_TIME_GREETING);
  assert.equal((await planner.prepare("CA3", "")).key, null);
  assert.equal((await planner.prepare("CA4", "+15555550999")).greeting, supervisor.FIRST_TIME_GREETING);
  for (const getCaller of [() => new Promise(() => {}), async () => Promise.reject(new Error("down"))]) {
    const broken = createCallPlanner({ memory: { ...memory, getCaller }, timeoutMs: 30 });
    assert.equal((await broken.prepare("CA5", NUMBER)).greeting, supervisor.FIRST_TIME_GREETING);
  }
  // A plan is claimed once, and only by the caller it was made for.
  assert.equal(planner.claim("CA1", NUMBER).previous, "walked_out");
  assert.equal(planner.claim("CA1", NUMBER).previous, null);
  await planner.prepare("CA6", NUMBER);
  assert.equal(planner.claim("CA6", "+15555550998").previous, null);
});

test("the TwiML asks for key presses and carries the greeting it was given", () => {
  const { relay } = parseTwiml(relayTwiml("agent.example.com", { greeting: "Welcome back.", audition: false }));
  assert.equal(relay?.attributes.welcomeGreeting, "Welcome back.");
  assert.equal(relay?.attributes.dtmfDetection, "true");
  assert.equal(parseTwiml(relayTwiml("agent.example.com", { audition: false })).relay?.attributes.welcomeGreeting, supervisor.FIRST_TIME_GREETING);
});

test("forget requests are found by a small keyword match", () => {
  for (const text of ["Please forget me", "forget about me.", "Delete my data", "erase everything you have", "remove my number", "please delete my data", "erase my number", "forget it, but delete my data"]) {
    assert.ok(asksToBeForgotten(text), text);
  }
  for (const text of ["Forget it", "Thanks, bye", "I will not forget this", "", undefined]) assert.ok(!asksToBeForgotten(text), String(text));
  for (const text of ["Don't forget me", "do not delete my data", "Never forget me", "please dont forget me", "forget it, my bad", "oh, forget about it, my mistake"]) {
    assert.ok(!asksToBeForgotten(text), text);
  }
});

test("withheld and non-number callers are never stored, read or deleted", async () => {
  const withheld = ["anonymous", "Anonymous", "Restricted", "Unknown", "+266696687", "+86282452253", "+8656696", "+7378742833", "+2562533", "client:alice", "", "15555550177", undefined, null];
  for (const from of withheld) assert.equal(firstTimePlan(from).key, null, String(from));
  assert.equal(firstTimePlan(NUMBER).key, callerKey(NUMBER));
  // Nothing is read from the memory for them either.
  let reads = 0;
  const memory = { ...createInMemoryStore(), getCaller: async () => (reads++, null) };
  const planner = createCallPlanner({ memory });
  for (const from of withheld) await planner.prepare("CA1", from);
  assert.equal(reads, 0);
});

test("a call without a plan from /twiml is a first call with no key", () => {
  const planner = createCallPlanner({});
  const plan = planner.claim("CA-unknown", NUMBER);
  assert.equal(plan.key, null);
  assert.equal(plan.greeting, supervisor.FIRST_TIME_GREETING);
});

// -- calls -------------------------------------------------------------------------------------------------------

test("after a resolved first shift the second call meets Walter, and the third June", async (t) => {
  const { memory, requests, newCall } = await startApp(t, [...resolvedScript(), ...resolvedScript(), ...resolvedScript()]);

  const first = newCall();
  assert.equal(await greetingOf(first), supervisor.FIRST_TIME_GREETING);
  assert.equal((await first.nextUnprompted()).text, dana.OPENING_LINE);
  await playUntilCode(first);
  await first.closed;
  assert.equal(requests[0].system, dana.SYSTEM_PROMPT);

  const saved = await stored(memory);
  assert.equal(saved?.shifts, 1);
  assert.deepEqual(
    { scenario: saved?.recent[0]?.scenario, outcome: saved?.recent[0]?.outcome, level: saved?.recent[0]?.level },
    { scenario: "late-delivery", outcome: "resolved", level: 1 },
  );
  assert.ok(saved?.lastTip && saved.lastTip in supervisor.TIP_LINES);

  const second = newCall();
  const greeting = await greetingOf(second);
  assert.notEqual(greeting, supervisor.FIRST_TIME_GREETING);
  assert.equal(greeting, supervisor.returningGreeting({ shifts: 1, lastOutcome: "resolved", lastTip: saved?.lastTip, sameCustomer: false }));
  assert.ok(greeting?.includes(/** @type {string} */ (supervisor.TIP_LINES[/** @type {string} */ (saved?.lastTip)])));
  const opening = await second.nextUnprompted();
  assert.equal(opening.text, walter.OPENING_LINE);
  assert.equal(baseCode(opening.lang), walter.VOICE.language);
  await playUntilCode(second);
  await second.closed;
  assert.equal(requests[4].system, walter.SYSTEM_PROMPT);
  assert.deepEqual(requests[4].messages.slice(0, 2), walter.seed());
  // The debrief names him.
  assert.match(String(requests[7].messages.at(-1)?.content), /^customer: Walter$/m);
  const afterTwo = await stored(memory);
  assert.deepEqual(
    { scenario: afterTwo?.recent[0]?.scenario, outcome: afterTwo?.recent[0]?.outcome, level: afterTwo?.recent[0]?.level },
    { scenario: "double-charge", outcome: "resolved", level: 2 },
  );

  const third = newCall();
  await greetingOf(third);
  const juneOpening = await third.nextUnprompted();
  assert.equal(juneOpening.text, june.OPENING_LINE);
  assert.equal(baseCode(juneOpening.lang), june.VOICE.language);
  await third.say("Hello.");
  assert.equal(requests[8].system, june.SYSTEM_PROMPT);
});

test("a caller who did not resolve Dana meets her again, and she remembers the last result", async (t) => {
  const { memory, requests, newCall } = await startApp(t, resolvedScript());
  await memory.recordShift(callerKey(NUMBER), { scenario: "late-delivery", outcome: "timeout", level: 1, startMood: 7, endMood: 5, signals: {}, tip: "try-concrete_step" });
  const call = newCall();
  const greeting = await greetingOf(call);
  assert.equal(greeting, supervisor.returningGreeting({ shifts: 1, lastOutcome: "timeout", lastTip: "try-concrete_step", sameCustomer: true }));
  assert.equal((await call.nextUnprompted()).text, dana.RETURNING_OPENING_LINES.timeout);
  await call.say("Hello again.");
  assert.equal(requests[0].system, dana.systemPrompt("timeout"));
  assert.deepEqual(requests[0].messages.slice(0, 2), dana.seed(dana.START_MOOD, dana.openingLine("timeout")));
});

test("Walter and June remember the last result with them, like Dana", () => {
  for (const customer of [walter, june]) {
    assert.equal(customer.systemPrompt(null), customer.SYSTEM_PROMPT);
    for (const previous of /** @type {const} */ (["resolved", "walked_out", "timeout"])) {
      const prompt = customer.systemPrompt(previous);
      assert.equal(prompt.replace(`# Last time\n${customer.LAST_TIME_NOTES[previous]}\n\n`, ""), customer.SYSTEM_PROMPT);
      assert.notEqual(customer.openingLine(previous), customer.OPENING_LINE);
      assert.equal(customerCharacter(customer.SCENARIO, previous).system, prompt);
    }
  }
});

test("a caller without a number is not stored and always gets the first-time greeting", async (t) => {
  const { memory, logs, newCall } = await startApp(t, [...resolvedScript(), ...resolvedScript()]);
  for (let round = 0; round < 2; round++) {
    const call = newCall("");
    assert.equal(await greetingOf(call), supervisor.FIRST_TIME_GREETING);
    assert.equal((await call.nextUnprompted()).text, dana.OPENING_LINE);
    await playUntilCode(call);
    await call.closed;
  }
  assert.equal(await memory.getCaller("anonymous"), null);
  assert.equal(await stored(memory), null);
  assert.ok(logs.every((line) => !line.includes(MARKER)));
});

test("asking the supervisor to forget you, in words, deletes the caller and the next call is a first call", async (t) => {
  const { memory, requests, logs, newCall } = await startApp(t, [...resolvedScript(), ...resolvedScript()], { closingDelayMs: 400 });
  // An earlier shift exists, so there is something to delete besides this call's own.
  await memory.recordShift(callerKey(NUMBER), { scenario: "late-delivery", outcome: "timeout", level: 1, startMood: 7, endMood: 5, signals: {} });

  const call = newCall();
  assert.notEqual(await greetingOf(call), supervisor.FIRST_TIME_GREETING);
  await call.nextUnprompted();
  await playUntilCode(call);
  const before = requests.length;
  const confirmation = await call.say(`Please forget me, ${MARKER}`);
  assert.equal(confirmation.text, supervisor.FORGOTTEN_LINE);
  assert.equal(requests.length, before, "the request is not sent to a model");
  await call.closed;

  assert.equal(await stored(memory), null, "neither the old shifts nor this call's shift are kept");
  const next = newCall();
  assert.equal(await greetingOf(next), supervisor.FIRST_TIME_GREETING);
  assert.equal((await next.nextUnprompted()).text, dana.OPENING_LINE);
  assert.ok(logs.every((line) => !line.includes(MARKER) && !line.includes(NUMBER)));
});

test("the star key asks to be forgotten too", async (t) => {
  const { memory, newCall } = await startApp(t, [...resolvedScript(), ...resolvedScript()], { closingDelayMs: 400 });
  const call = newCall();
  await greetingOf(call);
  await call.nextUnprompted();
  await playUntilCode(call);
  assert.ok((await stored(memory)) !== null);
  assert.equal(call.dtmf("*"), true, "the TwiML turned key detection on");
  assert.equal((await call.nextUnprompted()).text, supervisor.FORGOTTEN_LINE);
  await call.closed;
  assert.equal(await stored(memory), null);
  assert.equal(await greetingOf(newCall()), supervisor.FIRST_TIME_GREETING);
});

test("other keys, and the star key before the debrief, do nothing", async (t) => {
  const { memory, newCall } = await startApp(t, resolvedScript(), { closingDelayMs: 400 });
  const call = newCall();
  await greetingOf(call);
  await call.nextUnprompted();
  call.dtmf("*");
  await playUntilCode(call);
  call.dtmf("5");
  await call.closed;
  assert.equal(call.unprompted.some((utterance) => utterance.text === supervisor.FORGOTTEN_LINE), false);
  assert.equal((await stored(memory))?.shifts, 1);
});

test("a request to be forgotten during the debrief waits for her to finish, and the shift is not kept", async (t) => {
  captureLogs(t);
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const script = /** @type {Parameters<typeof fakeClaude>[0]} */ (resolvedScript());
  script[3] = { deltas: ["Nice work. ", "Call again."], gate: /** @type {Promise<void>} */ (gate) };
  const { client } = fakeClaude(script);
  const memory = createInMemoryStore();
  const key = callerKey(NUMBER);
  const sent = /** @type {any[]} */ ([]);
  const session = new CallSession({
    client,
    send: (message) => sent.push(message),
    closingDelayMs: () => 60_000,
    silenceMs: 0,
    memory,
    plan: { ...firstTimePlan(NUMBER), key },
    call: { callSid: "CA1", from: NUMBER },
  });
  t.after(() => session.close());
  session.start();
  await session.onPrompt("I am sorry, your parcel is late.");
  await session.onPrompt("I will sort this out for you personally.");
  const finishing = session.onPrompt("I am sending a replacement today by express.");
  while (session.phase !== "debrief") await new Promise((resolve) => setImmediate(resolve));
  await session.onDtmf("*");
  release();
  await finishing;
  const spoken = sent.filter((message) => message.type === "text").map((message) => message.token).join("");
  assert.ok(spoken.indexOf("Call again.") < spoken.indexOf(supervisor.FORGOTTEN_LINE), "after her debrief, not in the middle of it");
  assert.equal(await memory.getCaller(key), null);
  assert.equal(sent.some((message) => message.type === "end"), false);
});

test("without a store nothing is saved and forgetting says there is nothing to forget", async (t) => {
  captureLogs(t);
  const { client } = fakeClaude(resolvedScript());
  const sent = /** @type {any[]} */ ([]);
  const session = new CallSession({ client, send: (message) => sent.push(message), closingDelayMs: () => 60_000, silenceMs: 0 });
  t.after(() => session.close());
  session.start();
  await session.onPrompt("I am sorry, your parcel is late.");
  await session.onPrompt("I will sort this out for you personally.");
  await session.onPrompt("I am sending a replacement today by express.");
  await session.onPrompt("Forget me please");
  assert.ok(sent.some((message) => message.token === supervisor.NOTHING_TO_FORGET_LINE));
});

/**
 * A session in the debrief of a resolved shift. The debrief reply waits for `gate` when one is given.
 *
 * @param {import("node:test").TestContext} t
 * @param {{ memory: import("../src/memory/store.js").MemoryStore, gate?: Promise<void> | null, closingDelayMs?: number, timers?: any }} options
 */
async function debriefSession(t, { memory, gate = null, closingDelayMs = 60_000, timers = undefined }) {
  const script = /** @type {Parameters<typeof fakeClaude>[0]} */ (resolvedScript());
  if (gate) script[3] = { deltas: ["Nice work. ", "Call again."], gate };
  const { client } = fakeClaude(script);
  const sent = /** @type {any[]} */ ([]);
  const session = new CallSession({
    client,
    send: (message) => sent.push(message),
    closingDelayMs: () => closingDelayMs,
    silenceMs: 0,
    memory,
    ...(timers && { timers }),
    plan: { ...firstTimePlan(NUMBER), key: callerKey(NUMBER) },
    call: { callSid: "CA1", from: NUMBER },
  });
  t.after(() => session.close());
  session.start();
  await session.onPrompt("I am sorry, your parcel is late.");
  await session.onPrompt("I will sort this out for you personally.");
  return { session, sent };
}

test("a request to be forgotten during the debrief survives a hang-up before the debrief ends", async (t) => {
  captureLogs(t);
  /** @type {() => void} */
  let release = () => {};
  const gate = /** @type {Promise<void>} */ (new Promise((resolve) => (release = () => resolve())));
  const memory = createInMemoryStore();
  const key = callerKey(NUMBER);
  await memory.recordShift(key, { scenario: "late-delivery", outcome: "timeout", level: 1, startMood: 7, endMood: 5, signals: {} });
  const { session } = await debriefSession(t, { memory, gate });
  const finishing = session.onPrompt("I am sending a replacement today by express.");
  while (session.phase !== "debrief") await new Promise((resolve) => setImmediate(resolve));
  await session.onDtmf("*");
  session.close(); // the caller hangs up while she is still speaking
  release();
  await finishing;
  for (let tick = 0; tick < 5; tick++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await memory.getCaller(key), null, "the old shifts and this call's shift are gone");
  assert.equal(await planFor(memory).then((plan) => plan.greeting), supervisor.FIRST_TIME_GREETING);
});

/** @param {import("../src/memory/store.js").MemoryStore} memory */
const planFor = (memory) => createCallPlanner({ memory }).prepare("CA9", NUMBER);

test("the end timer does not cut off the confirmation while the deletion is still running", async (t) => {
  captureLogs(t);
  /** @type {Array<{ fn: () => void, active: boolean }>} */
  const pending = [];
  const timers = /** @type {any} */ ({
    setTimeout: (/** @type {() => void} */ fn) => {
      const entry = { fn, active: true };
      pending.push(entry);
      return entry;
    },
    clearTimeout: (/** @type {{ active: boolean }} */ entry) => {
      if (entry) entry.active = false;
    },
  });
  const fireAll = () => pending.splice(0).forEach((entry) => entry.active && entry.fn());
  /** @type {() => void} */
  let finishDeletion = () => {};
  const inner = createInMemoryStore();
  const memory = /** @type {import("../src/memory/store.js").MemoryStore} */ ({ ...inner, forgetCaller: async (/** @type {string} */ key) => (await new Promise((resolve) => (finishDeletion = () => resolve(undefined))), inner.forgetCaller(key)) });
  const { session, sent } = await debriefSession(t, { memory, timers });
  await session.onPrompt("I am sending a replacement today by express.");
  assert.equal(session.phase, "debrief");
  const asking = session.onDtmf("*"); // the end timer is armed already, the deletion is slow
  await new Promise((resolve) => setImmediate(resolve));
  fireAll(); // any timer that is still armed fires now
  assert.equal(sent.some((message) => message.type === "end"), false, "no end while the deletion runs");
  finishDeletion();
  await asking;
  assert.ok(sent.some((message) => message.token === supervisor.FORGOTTEN_LINE), "the confirmation was spoken");
  assert.equal(sent.some((message) => message.type === "end"), false, "and only then does the end timer start");
  fireAll();
  assert.equal(sent.filter((message) => message.type === "end").length, 1);
});
