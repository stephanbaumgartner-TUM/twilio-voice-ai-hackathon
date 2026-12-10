// @ts-check
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECK_NAMES, countWords, runChecks } from "../eval/checks.js";
import { playFixture } from "../eval/replay-call.js";
import { replayModel } from "../eval/replay-model.js";
import { CRITERION_KEYS, average, judgePrompt, parseScores } from "../eval/rubric.js";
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
