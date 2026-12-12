// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { debriefRequest, evaluateShift, goodTechniques, GROUNDING_RULE, NOTHING_WORKED, RUDE_CALLER } from "../src/call/debrief.js";
import { applyTurn, initialMood } from "../src/call/mood.js";
import { GOOD_SIGNALS } from "../src/call/signals.js";

/** @param {number} start @param {string[][]} turns */
const play = (start, turns) => turns.reduce((state, signals) => applyTurn(state, signals), initialMood(start));

test("the evaluation names the best and the worst round with their signals", () => {
  const state = play(7, [["rude"], ["policy_recital"], ["ownership"], ["restated_problem", "apology"]]);
  const evaluation = evaluateShift(state, "timeout");
  assert.equal(evaluation.rounds, 4);
  assert.deepEqual(evaluation.moodCurve, [9, 10, 8, 6]);
  assert.deepEqual(evaluation.bestRound, { round: 3, moodBefore: 10, moodAfter: 8, change: -2, signals: ["ownership"], silence: false });
  assert.equal(evaluation.worstRound?.round, 1);
  assert.deepEqual(evaluation.worstRound?.signals, ["rude"]);
});

test("a tie goes to the earliest round, and no drop or rise gives null", () => {
  const bigger = evaluateShift(play(7, [["empathy"], ["restated_problem"]]), "timeout");
  assert.equal(bigger.bestRound?.round, 2, "minus one, then minus two: the second is bigger");
  const same = evaluateShift(play(7, [["restated_problem"], ["concrete_step"]]), "resolved");
  assert.equal(same.bestRound?.round, 1, "minus two twice: the earliest");
  assert.equal(same.worstRound, null);
  const flat = evaluateShift(play(7, [["policy_recital", "empathy"]]), "timeout");
  assert.equal(flat.bestRound, null);
  assert.equal(flat.worstRound, null);
});

test("a silence is a round of its own and is marked as one", () => {
  const evaluation = evaluateShift(play(7, [["silence"], ["silence"], ["silence"]]), "walked_out");
  assert.equal(evaluation.rounds, 3);
  assert.equal(evaluation.worstRound?.silence, true);
  assert.match(debriefRequest(evaluation), /worst moment: reply 1 \(the caller was silent\), mood 7 to 8, signals: silence/);
});

test("missing techniques are the good ones that never counted", () => {
  // Customer one's good techniques: every good signal of her table. honest_unknown is not in it.
  const hers = GOOD_SIGNALS.filter((name) => name !== "honest_unknown");
  assert.deepEqual(goodTechniques(), hers);
  const evaluation = evaluateShift(play(7, [["apology", "rude"], ["ownership"]]), "timeout");
  assert.deepEqual(evaluation.missingTechniques, hers.filter((name) => name !== "apology" && name !== "ownership"));
  assert.deepEqual(evaluation.signals, { apology: 1, rude: 1, ownership: 1 });
  assert.deepEqual(evaluateShift(play(7, [hers.slice(0, 3), hers.slice(3)]), "resolved").missingTechniques, []);
});

test("missing techniques follow the customer's own weights", () => {
  // June shrugs at a stock apology and empathy, so they are no technique she misses; honest_unknown is.
  const june = { weights: { apology: 0, empathy: 0, asked_question: -2, concrete_step: -2, honest_unknown: -2, rude: 3 } };
  const evaluation = evaluateShift(play(7, [["concrete_step"]]), "timeout", june);
  assert.deepEqual(evaluation.missingTechniques, ["asked_question", "honest_unknown"]);
});

test("the debrief request names the customer on its last line", () => {
  const text = debriefRequest(evaluateShift(play(7, [["rude"]]), "timeout"), "Walter");
  assert.match(text, /\ncustomer: Walter$/);
  assert.doesNotMatch(debriefRequest(evaluateShift(play(7, [["rude"]]), "timeout")), /customer:/);
});

test("the debrief request is round numbers and signal names only", () => {
  const state = play(7, [["off_topic"], ["told_to_calm_down"], ["rude"]]);
  assert.equal(
    debriefRequest(evaluateShift(state, "walked_out")),
    [
      "[shift over]",
      "outcome: walked_out",
      "mood: 7 at start, 10 at end",
      "mood curve: 8, 10, 10",
      "signals: off_topic 1, told_to_calm_down 1, rude 1",
      "replies: 3",
      "best moment: none",
      "worst moment: reply 2, mood 8 to 10, signals: told_to_calm_down",
      "techniques never used: apology, empathy, asked_question, restated_problem, ownership, concrete_step",
      "techniques that counted: none",
      GROUNDING_RULE,
      NOTHING_WORKED,
      RUDE_CALLER,
    ].join("\n"),
  );
});

test("the debrief request tells her to name only what is listed, and says so when no technique worked", () => {
  const nothing = debriefRequest(evaluateShift(play(7, [["no_progress"], ["no_progress"], ["no_progress"]]), "walked_out"), "Dana");
  assert.match(nothing, /Only name techniques and moments that appear in the facts above\. Never invent events/);
  assert.match(nothing, /techniques that counted: none/);
  assert.match(nothing, /No good technique counted in this shift\. Say so kindly/);
  assert.match(nothing, /signals: no_progress 3/);
  assert.match(nothing, /\ncustomer: Dana$/);
  const good = debriefRequest(evaluateShift(play(7, [["apology"], ["concrete_step"]]), "timeout"));
  assert.match(good, /techniques that counted: apology, concrete_step/);
  assert.match(good, /Never invent events/);
  assert.doesNotMatch(good, /No good technique counted/);
});

test("the debrief request asks her to name rudeness only when the caller was rude", () => {
  const rude = debriefRequest(evaluateShift(play(7, [["apology"], ["rude"]]), "walked_out"), "June");
  assert.match(rude, /The caller was rude to the customer\. Say plainly and calmly that insulting a customer is never okay/);
  assert.match(rude, /\ncustomer: June$/);
  const polite = debriefRequest(evaluateShift(play(7, [["apology"], ["told_to_calm_down"]]), "walked_out"), "June");
  assert.doesNotMatch(polite, /was rude/);
});
