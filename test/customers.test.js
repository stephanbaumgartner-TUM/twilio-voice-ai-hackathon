// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { applyTurn, initialMood, outcome, RULES } from "../src/call/mood.js";
import { CUSTOMERS, customerCharacter } from "../src/characters/index.js";
import * as dana from "../src/characters/customer-dana.js";
import * as june from "../src/characters/customer-june.js";
import * as walter from "../src/characters/customer-walter.js";
import * as supervisor from "../src/characters/supervisor.js";
import { BEGIN_MARKER } from "../src/scenarios/data-block.js";
import { validateScenario } from "../src/scenarios/format.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";
import { baseCode } from "./band-codes.js";

// Customers two and three (LEG-35): their own weights as data, their own case, voice and fixed lines.

/** @param {import("../src/call/mood.js").Temperament} temperament @param {string[][]} turns */
const play = (temperament, turns, start = 7) => turns.reduce((state, signals) => applyTurn(state, signals, { temperament }), initialMood(start));

test("customer one's weights are the engine's first table, and the default of applyTurn", () => {
  assert.equal(dana.TEMPERAMENT.weights, RULES);
  assert.equal(dana.TEMPERAMENT.repeats, undefined);
  const turns = [["apology"], ["apology", "rude"], ["apology", "empathy"], ["honest_unknown", "concrete_step"], ["silence"]];
  assert.deepEqual(play(dana.TEMPERAMENT, turns), turns.reduce((state, signals) => applyTurn(state, signals), initialMood(7)));
  // honest_unknown is not in her table: it changes nothing for her.
  assert.equal(applyTurn(initialMood(7), ["honest_unknown"]).mood, 7);
});

test("the same caller turn moves Walter and June differently", () => {
  /** @param {string[]} signals */
  const change = (signals) => ({
    dana: play(dana.TEMPERAMENT, [signals]).mood - 7,
    walter: play(walter.TEMPERAMENT, [signals]).mood - 7,
    june: play(june.TEMPERAMENT, [signals]).mood - 7,
  });
  // Warmth: Walter melts, June shrugs.
  assert.deepEqual(change(["apology", "empathy"]), { dana: -2, walter: -2, june: 0 });
  assert.deepEqual(change(["empathy"]), { dana: -1, walter: -2, june: 0 });
  // Precision and honesty: June more than Walter.
  assert.deepEqual(change(["honest_unknown"]), { dana: 0, walter: -1, june: -2 });
  assert.deepEqual(change(["restated_problem"]), { dana: -2, walter: -1, june: -2 });
  // Quoting rules at June hurts more; talking over Walter does.
  assert.deepEqual(change(["policy_recital"]), { dana: 1, walter: 1, june: 2 });
  assert.deepEqual(change(["interrupted"]), { dana: 1, walter: 2, june: 1 });
});

test("Walter: the first apology helps, every later one counts as repeated_apology and makes it worse", () => {
  const state = play(walter.TEMPERAMENT, [["apology"], ["apology"], ["apology", "empathy"]]);
  assert.deepEqual(state.curve, [7, 6, 7, 6]);
  assert.deepEqual(
    state.rounds.map((round) => round.signals),
    [["apology"], ["repeated_apology"], ["repeated_apology", "empathy"]],
  );
  assert.deepEqual(state.counted, { apology: 1, repeated_apology: 2, empathy: 1 });
  // Repeated apologies are not calming, so they are never capped at two.
  assert.equal(play(walter.TEMPERAMENT, [["apology"], ["apology"], ["apology"], ["apology"]], 5).mood, 7);
});

test("June: a stock apology does nothing and is not counted as a technique; precision resolves the shift", () => {
  const sorry = play(june.TEMPERAMENT, [["apology"], ["apology"], ["apology"]]);
  assert.equal(sorry.mood, 7);
  assert.equal(sorry.counted.apology, undefined);
  assert.deepEqual(sorry.rounds.map((round) => round.signals), [[], [], []]);
  const precise = play(june.TEMPERAMENT, [["restated_problem", "asked_question"], ["honest_unknown"], ["concrete_step"]]);
  assert.deepEqual(precise.curve, [7, 5, 3, 1]);
  assert.equal(outcome(precise), "resolved");
});

test("every weight table covers the server-measured signals and only known signals", () => {
  for (const customer of Object.values(CUSTOMERS)) {
    const { weights, repeats = {} } = customer.TEMPERAMENT;
    assert.ok(Object.hasOwn(weights, "silence") && Object.hasOwn(weights, "interrupted"), customer.NAME);
    assert.ok((weights.concrete_step ?? 0) < 0, `${customer.NAME}: a concrete step must calm, or no shift can be resolved`);
    for (const target of Object.values(repeats)) assert.ok(target && Object.hasOwn(weights, target), customer.NAME);
    for (const weight of Object.values(weights)) assert.ok(Number.isInteger(weight) && Math.abs(/** @type {number} */ (weight)) <= 3);
  }
});

test("a scenario file can choose Walter or June, who keep their rules and get the file's texts as data", () => {
  for (const [temperament, customer] of /** @type {const} */ ([["walter", walter], ["june", june]])) {
    const scenario = validateScenario(
      { company: "Acme Net", product: "Fibre", whatHappened: ["a"], customerWants: ["b"], supportMayOffer: ["c"], temperament, startMood: 6 },
      "x",
    );
    const character = customerCharacter(scenario);
    assert.ok(character.system.startsWith(customer.SYSTEM_PROMPT.slice(0, 40)));
    assert.ok(character.system.includes(BEGIN_MARKER));
    assert.equal(character.lines.noAnswer, customer.NO_ANSWER_LINE_ANY_CASE);
    assert.equal(character.seed[1]?.content, `[signals: none]\n${scenario.openingLine}`);
  }
  assert.throws(
    () => validateScenario({ company: "A", product: "B", whatHappened: ["a"], customerWants: ["b"], supportMayOffer: ["c"], temperament: "ruth", startMood: 6 }, "x"),
    /must be one of: dana, walter, june/,
  );
});

/** @param {string} signals @param {string} spoken */
const reply = (signals, spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });

for (const customer of [dana, walter, june]) {
  test(`${customer.NAME} plays a whole call through the simulator with the stand-in model`, async (t) => {
    captureLogs(t, "silent");
    const { client, requests } = fakeClaude([
      reply("restated_problem, ownership", "Okay. Go on."),
      reply("concrete_step, asked_question", "That sounds better."),
      reply("concrete_step, empathy, honest_unknown", "Fine. Thank you."),
      reply("concrete_step", "Thank you."),
      { deltas: ["Well handled. Call again for the next shift."] },
    ]);
    const scenarios = { byName: new Map([[customer.SCENARIO.id, customer.SCENARIO]]), forced: customer.SCENARIO };
    const app = buildApp({ client, scenarios, session: { closingDelayMs: () => 0, silenceMs: 0 } });
    t.after(() => app.close());
    const call = new SimulatedCall({ baseUrl: await app.listen({ port: 0, host: "127.0.0.1" }) });
    t.after(() => call.hangup());
    await call.setup();
    const opening = await call.nextUnprompted();
    assert.deepEqual({ ...opening, lang: baseCode(opening.lang) }, { text: customer.OPENING_LINE, lang: customer.VOICE.language });
    // A filler sound gets the fixed line in the customer's own words and voice, with no model call.
    const repeat = await call.say("uh");
    assert.deepEqual([repeat.text, baseCode(repeat.lang)], [customer.REPEAT_LINE, customer.VOICE.language]);
    assert.equal(requests.length, 0);
    for (const line of ["You were charged and nothing happened. I will sort it.", "I will fix it today.", "I'll find out and call you."]) {
      const answer = await call.say(line);
      assert.equal(baseCode(answer.lang), customer.VOICE.language);
      assert.doesNotMatch(answer.text, /signals/);
      if (requests.some((request) => request.system === supervisor.SYSTEM_PROMPT)) break;
    }
    assert.equal(requests[0].system, customer.SYSTEM_PROMPT);
    const debrief = requests.find((request) => request.system === supervisor.SYSTEM_PROMPT);
    assert.ok(debrief, "the shift was resolved and debriefed");
    assert.match(String(debrief.messages.at(-1)?.content), new RegExp(`^outcome: resolved$[\\s\\S]*^customer: ${customer.NAME}$`, "m"));
    const last = await call.nextUnprompted();
    assert.deepEqual({ ...last, lang: baseCode(last.lang) }, { text: customer.RESOLVED_LINE, lang: customer.VOICE.language });
    assert.equal(call.protocolErrors.length, 0);
  });
}
