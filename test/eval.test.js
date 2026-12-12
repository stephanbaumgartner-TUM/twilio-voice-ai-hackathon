// @ts-check
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECK_NAMES, countWords, runChecks } from "../eval/checks.js";
import { playFixture } from "../eval/replay-call.js";
import { replayModel } from "../eval/replay-model.js";
import { CRITERIA, CRITERION_KEYS, average, judgePrompt, parseScores, rewindFact } from "../eval/rubric.js";
import * as supervisor from "../src/characters/supervisor.js";
import { CALLERS, OFFERS, callersFor } from "../eval/callers/index.js";
import { SYSTEM_PROMPT as SUPERVISOR_PROMPT } from "../src/characters/supervisor.js";
import { captureLogs } from "./capture-logs.js";

/** @param {string} text @param {"customer" | "supervisor"} [speaker] */
const say = (text, speaker = "customer") => [{ speaker, text }];
/** @param {{ speaker: "customer" | "supervisor", text: string }[]} utterances */
const names = (utterances) => runChecks(utterances).map((v) => v.check);

test("checks: a spoken stage line is a violation", () => {
  assert.deepEqual(names(say("[signals: rude]\nHello.")), [CHECK_NAMES.noStageLine]);
  assert.deepEqual(names(say("Hello there.")), []);
});

test("checks: customer length counts words without audio tags", () => {
  const words = (/** @type {number} */ n) => Array(n).fill("word").join(" ");
  assert.deepEqual(names(say(`[sighs] ${words(45)}`)), []);
  assert.deepEqual(names(say(words(46))), [CHECK_NAMES.customerLength]);
  assert.deepEqual(names(say(words(46), "supervisor")), []);
  assert.equal(countWords("[sighs] one [pause] two"), 2);
});

test("checks: markdown is flagged, audio tags are not", () => {
  for (const text of ["This is **bold**.", "Run `this`.", "# Heading", "Intro\n- one\n- two", "1. First", "That is _really_ bad.", "See [here](http://x.y)."]) {
    assert.deepEqual(names(say(text)), [CHECK_NAMES.noMarkdown], text);
  }
  for (const text of ["[sighs] Fine.", "Well [pause] okay. [exhales]", "It is snake_case_ok in my_order."]) {
    assert.deepEqual(names(say(text)), [], text);
  }
});

const goodScores = Object.fromEntries(CRITERION_KEYS.map((key) => [key, { score: 4, reason: "fine" }]));

test("rubric: parseScores accepts plain and fenced JSON", () => {
  assert.deepEqual(parseScores(JSON.stringify(goodScores)), goodScores);
  assert.deepEqual(parseScores("```json\n" + JSON.stringify(goodScores) + "\n```"), goodScores);
  assert.equal(average(/** @type {any} */ (goodScores)), 4);
});

test("rubric: parseScores rejects bad answers", () => {
  const missing = { ...goodScores };
  delete missing.in_role;
  assert.throws(() => parseScores(JSON.stringify(missing)), /in_role/);
  assert.throws(() => parseScores(JSON.stringify({ ...goodScores, in_role: { score: 6, reason: "x" } })), /in_role/);
  assert.throws(() => parseScores(JSON.stringify({ ...goodScores, in_role: { score: 3.5, reason: "x" } })), /in_role/);
  assert.throws(() => parseScores(JSON.stringify({ ...goodScores, in_role: { score: 3, reason: " " } })), /reason/);
  assert.throws(() => parseScores("not json"), /JSON/);
});

test("rubric: the judge prompt names every criterion", () => {
  const { system, user } = judgePrompt(say("Hello."), { outcome: "resolved", moodCurve: [5, 3] });
  for (const key of CRITERION_KEYS) assert.ok(system.includes(key));
  assert.ok(user.includes("resolved") && user.includes("customer: Hello."));
});

/** @param {ReturnType<typeof replayModel>["client"]} client @param {unknown} system */
async function ask(client, system) {
  const stream = client.messages.stream({ system });
  /** @type {string[]} */
  const deltas = [];
  stream.on("text", (/** @type {string} */ d) => deltas.push(d));
  await stream.finalMessage();
  return deltas;
}

test("replay model: customer turns in order, debrief for the supervisor prompt", async () => {
  const model = replayModel({ caller: "x", turns: [{ caller: "a", customer: "One two three." }, { caller: "b", customer: "Four." }], debrief: "Well done." });
  assert.equal((await ask(model.client, "something")).join(""), "One two three.");
  assert.ok((await ask(model.client, "something")).length >= 1);
  const debrief = await ask(model.client, [{ type: "text", text: SUPERVISOR_PROMPT }]);
  assert.equal(debrief.join(""), "Well done.");
  assert.deepEqual(model.counts, { requests: 3, customer: 2, supervisor: 1 });
  assert.equal((await ask(model.client, SUPERVISOR_PROMPT)).join(""), "Well done.");
});

test("replay model: a missing reply fails the request clearly", async () => {
  const model = replayModel({ caller: "x", turns: [] });
  await assert.rejects(ask(model.client, "something"), /no reply for customer turn 1/);
  assert.equal(model.errors.length, 1);
});

test("replay: a small fixture runs through the real app", async (t) => {
  captureLogs(t, "silent");
  const result = await playFixture({
    caller: "inline",
    turns: [
      { caller: "I am so sorry about your plant. Let me fix this.", customer: "[signals: apology, ownership]\nThank you. Please do." },
      { caller: "I will send a new one today and email you the tracking.", customer: "[signals: concrete_step, ownership, empathy]\nOkay. That works for me." },
      { caller: "Is there anything else I can do?", customer: "[signals: asked_question]\nNo, that is all." },
    ],
    debrief: "You listened and you offered a clear next step. Next time ask one question first. Call again for the next shift.",
  });
  assert.deepEqual(result.fixtureErrors, []);
  assert.equal(result.outcome, "resolved");
  assert.equal(result.turnsPlayed, 3);
  assert.deepEqual(result.requests, { requests: 4, customer: 3, supervisor: 1 });
  assert.deepEqual(runChecks(result.utterances), []);
  assert.ok(result.utterances.some((u) => u.speaker === "supervisor" && u.text.startsWith("You listened")));
});

test("replay: a whisper tip is recorded right after the reply it followed, before the next caller turn", async (t) => {
  captureLogs(t, "silent");
  const result = await playFixture({
    caller: "inline",
    turns: [
      { caller: "One.", customer: "[signals: none]\nCustomer first." },
      { caller: "Two.", customer: "[signals: none]\nCustomer second." },
      { caller: "Three.", customer: "[signals: none]\nCustomer third." },
    ],
    debrief: "That was slow. Call again.",
  });
  const texts = result.utterances.map((u) => u.text);
  const second = texts.indexOf("Customer second.");
  assert.match(texts[second + 1] ?? "", /^Psst\. /);
  assert.equal(result.utterances[second + 1]?.speaker, "supervisor");
  assert.ok(texts.indexOf("Customer third.") > second + 1);
});

test("replay: an unused fixture turn is a fixture error", async (t) => {
  captureLogs(t, "silent");
  const result = await playFixture({
    caller: "inline",
    turns: [
      { caller: "Calm down.", customer: "[signals: rude, blamed_customer, told_to_calm_down]\nExcuse me?" },
      { caller: "Your fault.", customer: "[signals: blamed_customer]\nWow." },
      { caller: "Never mind.", customer: "[signals: none]\nWhatever." },
    ],
    debrief: "That went badly.",
  });
  assert.equal(result.outcome, "walked_out");
  assert.ok(result.fixtureErrors.some((e) => /never played/.test(e)));
});

test("fixtures in eval/dry-run parse and carry all six scores", (t) => {
  const dir = new URL("../eval/dry-run/", import.meta.url);
  if (!existsSync(dir)) return t.skip("no eval/dry-run folder yet");
  const files = readdirSync(dir).filter((file) => file.endsWith(".json"));
  if (files.length === 0) return t.skip("no fixtures yet");
  for (const file of files) {
    const fixture = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    assert.ok(Array.isArray(fixture.turns) && fixture.turns.length > 0, file);
    for (const turn of fixture.turns) assert.equal(typeof turn.customer, "string", file);
    for (const key of CRITERION_KEYS) {
      assert.ok(Number.isInteger(fixture.scores?.[key]?.score), `${file}: ${key}`);
      assert.ok(fixture.scores[key].reason, `${file}: ${key} reason`);
    }
  }
});

test("fixtures of the other customers parse, name their customer, and replay cleanly with that customer's weights", async (t) => {
  captureLogs(t, "silent");
  for (const customer of ["walter", "june"]) {
    const dir = new URL(`../eval/dry-run/${customer}/`, import.meta.url);
    const files = readdirSync(dir).filter((file) => file.endsWith(".json"));
    assert.ok(files.length >= 2, customer);
    for (const file of files) {
      const fixture = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
      assert.equal(fixture.customer, customer, file);
      for (const key of CRITERION_KEYS) assert.ok(Number.isInteger(fixture.scores?.[key]?.score), `${customer}/${file}: ${key}`);
      const result = await playFixture(fixture);
      assert.deepEqual(result.fixtureErrors, [], `${customer}/${file}`);
      assert.deepEqual(runChecks(result.utterances), [], `${customer}/${file}`);
      assert.notEqual(result.outcome, "none", `${customer}/${file}`);
    }
  }
});

test("replay: the same caller turns give Walter and June different mood curves", async (t) => {
  captureLogs(t, "silent");
  const turns = [
    { caller: "I'm so sorry, I understand how frustrating this is.", customer: "[signals: apology, empathy]\nRight." },
    { caller: "I'll find out what happened and call you back today.", customer: "[signals: honest_unknown, concrete_step]\nOkay." },
  ];
  const walter = await playFixture({ caller: "inline", customer: "walter", turns, debrief: "Fine." });
  const june = await playFixture({ caller: "inline", customer: "june", turns, debrief: "Fine." });
  assert.deepEqual(walter.moodCurve, [7, 5, 3]);
  assert.deepEqual(june.moodCurve, [7, 7, 5]);
  assert.ok(walter.utterances.some((u) => u.speaker === "customer" && u.text === "Right."));
  await assert.rejects(playFixture({ caller: "inline", customer: "nobody", turns }), /Unknown customer nobody/);
});

test("rubric: the judge hears which customer it is, and in_role names no single customer", () => {
  assert.doesNotMatch(CRITERIA.in_role, /Dana|her\b|she\b/);
  assert.match(judgePrompt(say("Hello."), { outcome: "resolved", moodCurve: [7] }, "walter").user, /^The customer in this call: Walter/);
  assert.match(judgePrompt(say("Hello."), { outcome: "resolved", moodCurve: [7] }).user, /^The customer in this call: Dana/);
});

test("scripted callers exist for every customer's case, with that case's offers", () => {
  for (const scenario of ["late-delivery", "double-charge", "wrong-plant"]) {
    const callers = callersFor(scenario);
    assert.equal(callers.length, 7);
    assert.deepEqual(callers.filter((caller) => caller.rewind).map((caller) => caller.id), ["second-chance"], "one caller takes the rewind");
    assert.ok(callers.every((caller) => caller.prompt.includes(OFFERS[/** @type {keyof typeof OFFERS} */ (scenario)])));
  }
  assert.deepEqual(CALLERS, callersFor());
  assert.throws(() => callersFor("nope"), /No scripted callers/);
});

test("replay: the second-chance fixture takes the rewind, the server compares the two tries, and every other fixture has none", async (t) => {
  captureLogs(t, "silent");
  const dir = new URL("../eval/dry-run/", import.meta.url);
  const fixture = JSON.parse(readFileSync(new URL("second-chance.json", dir), "utf8"));
  const result = await playFixture(fixture);
  assert.deepEqual(result.fixtureErrors, []);
  assert.equal(result.outcome, "resolved");
  assert.deepEqual(result.rewind, { round: 2, firstChange: 1, secondChange: -2, verdict: "better" });
  assert.deepEqual(runChecks(result.utterances), []);
  const texts = result.utterances.map((u) => u.text);
  const offer = texts.indexOf(supervisor.REWIND_OFFER_PHONE_LINE);
  assert.ok(offer > 0);
  // The customer says the line the caller answered badly again (her reply of round one), the caller's answer is not recorded, her reply and the verdict follow.
  assert.equal(texts[offer + 1], "Thank you. Nine days. So what happens now?");
  assert.equal(texts[offer + 2], "That's what I wanted to hear. Today, and free. Okay.");
  assert.equal(texts[offer + 3], supervisor.REWIND_LINES.better);
  assert.match(texts[offer + 4] ?? "", /^Your shift code is /);
  assert.deepEqual(result.requests, { requests: 6, customer: 5, supervisor: 1 });

  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "second-chance.json")) {
    const other = await playFixture(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
    assert.equal(other.rewind, null, file);
    assert.ok(!other.utterances.some((u) => u.text === supervisor.REWIND_OFFER_PHONE_LINE), `${file}: no offer`);
  }
});

test("replay: a fixture with a rewind that the server never offers is a fixture error", async (t) => {
  captureLogs(t, "silent");
  // The mood never rises here, so there is no worst round and no offer.
  const result = await playFixture(
    {
      caller: "inline",
      turns: [
        { caller: "I am sorry, that is nine days late.", customer: "[signals: apology, restated_problem]\nOkay." },
        { caller: "I will send a new one today by express.", customer: "[signals: concrete_step, ownership]\nFine." },
        { caller: "And I will call you tomorrow.", customer: "[signals: concrete_step, empathy]\nGood." },
      ],
      debrief: "Clean shift. Call again.",
      rewind: { caller: "Sorry.", customer: "[signals: apology]\nOkay." },
    },
    { endTimeoutMs: 600 },
  );
  assert.ok(result.fixtureErrors.some((error) => /no offer/.test(error)), result.fixtureErrors.join(" | "));
  assert.equal(result.rewind, null);
});

test("rubric: the judge is given the rewind's numbers and judges it under ends_with_debrief", () => {
  const rewind = { round: 2, firstChange: 1, secondChange: -2, verdict: "better" };
  assert.equal(
    rewindFact(rewind),
    "Rewind after the debrief: the caller replayed round 2. The mood change of the first try was +1, of the second try -2. Verdict computed by the server: better.",
  );
  const { system, user } = judgePrompt(say("Hello."), { outcome: "resolved", moodCurve: [7, 5, 6, 4, 2], rewind });
  assert.ok(user.includes(rewindFact(rewind)));
  assert.match(system, /judge the rewind under ends_with_debrief/);
  assert.match(CRITERIA.ends_with_debrief, /rewind/);
  assert.ok(rewindFact({ ...rewind, secondChange: null }).includes("of the second try unknown"));
  assert.ok(!judgePrompt(say("Hello."), { outcome: "resolved", moodCurve: [7] }).user.includes("Rewind after the debrief"), "no rewind, no line");
});
