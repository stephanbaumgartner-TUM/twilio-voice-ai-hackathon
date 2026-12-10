// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStageLineFilter, MAX_STAGE_LINE_LENGTH, parseStageLine, spokenPart } from "../src/call/stage-line.js";

/**
 * Runs tokens through a filter.
 * @param {string[]} tokens
 */
function run(tokens) {
  /** @type {string[][]} */
  const reports = [];
  /** @type {string[]} */
  const spoken = [];
  let lasts = 0;
  const filter = createStageLineFilter({
    onSignals: (signals) => reports.push(signals),
    say: (token, last) => {
      spoken.push(token);
      if (last) lasts += 1;
    },
  });
  for (const token of tokens) filter.push(token);
  filter.end();
  filter.end();
  return { reports, text: spoken.join(""), lasts };
}

/** @param {string} text @param {number[]} cuts */
function splitAt(text, cuts) {
  const points = [0, ...cuts, text.length];
  return points.slice(1).map((end, i) => text.slice(points[i], end));
}

const REPLY = "[signals: apology, restated_problem]\nSaturday, yes. [sighs] At least someone read my order.";
const SPOKEN = "Saturday, yes. [sighs] At least someone read my order.";

test("a stage line in one token is removed and its signals are reported once", () => {
  const { reports, text, lasts } = run([REPLY]);
  assert.deepEqual(reports, [["apology", "restated_problem"]]);
  assert.equal(text, SPOKEN);
  assert.equal(lasts, 1);
});

test("the stage line split in the middle of a word gives the same result", () => {
  const { reports, text } = run(["[sig", "nals: apo", "logy]\nHello"]);
  assert.deepEqual(reports, [["apology"]]);
  assert.equal(text, "Hello");
});

test("at least ten different splittings give the same spoken text and signals", () => {
  const splittings = [
    [],
    [1],
    [5],
    [9, 10],
    [4, 12, 20],
    [8, 9, 10, 11],
    [36, 37],
    [37, 38],
    [38],
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    Array.from({ length: REPLY.length - 1 }, (_, i) => i + 1),
    [REPLY.indexOf("]"), REPLY.indexOf("]") + 1],
    [REPLY.indexOf("[sighs")],
    [REPLY.indexOf("[sighs") + 3],
  ];
  assert.ok(splittings.length >= 10);
  for (const cuts of splittings) {
    const { reports, text } = run(splitAt(REPLY, cuts));
    assert.equal(text, SPOKEN, `cuts ${cuts}`);
    assert.deepEqual(reports, [["apology", "restated_problem"]], `cuts ${cuts}`);
  }
});

test("[signals: none] gives no signals", () => {
  const { reports, text } = run(["[signals: none]\n", "Fine."]);
  assert.deepEqual(reports, [[]]);
  assert.equal(text, "Fine.");
});

test("a reply without a stage line is spoken as it is, with no signals", () => {
  const { reports, text } = run(["Hello", " there", "."]);
  assert.deepEqual(reports, [[]]);
  assert.equal(text, "Hello there.");
});

test("audio tags are kept, also at the very start of a reply", () => {
  for (const tokens of [["[sighs] Okay."], ["[", "sig", "hs", "] Okay."], ["[s", "ighs] Okay."]]) {
    const { reports, text } = run(tokens);
    assert.deepEqual(reports, [[]]);
    assert.equal(text, "[sighs] Okay.");
  }
});

test("audio tags after the stage line are kept", () => {
  const { text } = run(["[signals: empathy]\n[sighs] Okay."]);
  assert.equal(text, "[sighs] Okay.");
});

test("unknown signal names are dropped, duplicates collapse", () => {
  const { reports } = run(["[signals: apology, hack_the_mood, apology, interrupted]\nHi."]);
  assert.deepEqual(reports, [["apology"]]);
});

test("a malformed stage line is never spoken and counts as no signals", () => {
  for (const line of ["[signals: Apology]", "[signals:apology]", "[signals: apology,rude]", "[signals: ]"]) {
    const { reports, text } = run([`${line}\nHello.`]);
    assert.deepEqual(reports, [[]], line);
    assert.equal(text, "Hello.", line);
  }
});

test("a stage line without a closing bracket ends at the newline", () => {
  const { reports, text } = run(["[signals: apology\nHello."]);
  assert.deepEqual(reports, [[]]);
  assert.equal(text, "Hello.");
});

test("text on the same line after the stage line is spoken", () => {
  const { reports, text } = run(["[signals: rude] Excuse me?"]);
  assert.deepEqual(reports, [["rude"]]);
  assert.equal(text, "Excuse me?");
});

test("leading whitespace before the stage line is ignored", () => {
  const { reports, text } = run(["\n ", "[signals: ownership]\nOkay."]);
  assert.deepEqual(reports, [["ownership"]]);
  assert.equal(text, "Okay.");
});

test("a stage line that never ends is dropped at the size bound and the rest is spoken", () => {
  const { reports, text } = run(["[signals: ", "x".repeat(MAX_STAGE_LINE_LENGTH), "more ", "text"]);
  assert.deepEqual(reports, [[]]);
  assert.equal(text, "more text");
});

test("a stream that ends inside the stage line speaks nothing and reports no signals", () => {
  for (const tokens of [["[sig"], ["[signals: apol"], ["[signals: apology]"]]) {
    const { reports, text, lasts } = run(tokens);
    assert.equal(text, "", tokens.join(""));
    assert.equal(reports.length, 1);
    assert.equal(lasts, 1);
  }
});

test("an empty reply reports no signals and still ends", () => {
  const { reports, text, lasts } = run([]);
  assert.deepEqual(reports, [[]]);
  assert.equal(text, "");
  assert.equal(lasts, 1);
});

test("the stage line text in the middle of a reply is not touched", () => {
  const { text } = run(["Well. [signals: rude] is what you said."]);
  assert.equal(text, "Well. [signals: rude] is what you said.");
});

test("say(token, last) can stand in for the say of a Conversation", () => {
  /** @type {string[][]} */
  const reports = [];
  /** @type {Array<[string, boolean]>} */
  const out = [];
  const filter = createStageLineFilter({ onSignals: (s) => reports.push(s), say: (t, last) => out.push([t, last]) });
  filter.say("[signals: concrete_", false);
  filter.say("step]\nFriday.", false);
  filter.say("", true);
  assert.deepEqual(reports, [["concrete_step"]]);
  assert.deepEqual(out, [
    ["Friday.", false],
    ["", true],
  ]);
});

test("parseStageLine", () => {
  assert.deepEqual(parseStageLine("[signals: none]"), []);
  assert.deepEqual(parseStageLine("[signals: rude, apology]"), ["apology", "rude"]);
  assert.deepEqual(parseStageLine("nonsense"), []);
});

test("spokenPart is what the filter lets through", () => {
  assert.equal(spokenPart("[signals: apology]\nOkay, go on."), "Okay, go on.");
  assert.equal(spokenPart("[signals: apology]\n"), "");
  assert.equal(spokenPart("[signals: apol"), "");
  assert.equal(spokenPart("  Hello."), "Hello.");
  assert.equal(spokenPart("[signals: apology]\nI don't even know."), "I don't even know.");
  assert.equal(spokenPart("[sig\nI don't even know."), "I don't even know.");
  assert.equal(spokenPart("[\n"), "");
});
