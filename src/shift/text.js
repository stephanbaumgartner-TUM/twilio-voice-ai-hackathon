// @ts-check
import { GOOD_SIGNALS } from "../call/signals.js";

// Plain-English wording for the shift report. Everything here is fixed text keyed by signal names and
// outcomes: the report never contains a word of the call and never a word a model wrote.

/** What the caller did, per signal, as one readable phrase. */
export const SIGNAL_PHRASES = /** @type {Record<import("../call/mood.js").Signal, string>} */ ({
  apology: "You apologised",
  empathy: "You showed you understood how they feel",
  asked_question: "You asked a real question",
  restated_problem: "You said the problem back to them",
  ownership: "You took ownership",
  concrete_step: "You offered a concrete next step",
  honest_unknown: "You said honestly that you would find out",
  policy_recital: "You quoted policy",
  off_topic: "You went off topic",
  told_to_calm_down: "You told them to calm down",
  hold_or_transfer: "You put them on hold or passed them on",
  dismissive: "You played the problem down",
  blamed_customer: "You blamed the customer",
  rude: "You were rude",
  interrupted: "You talked over them",
  silence: "You left them waiting",
  repeated_apology: "You kept apologising",
  no_progress: "You gave them nothing to work with",
});

/** What to do instead, per signal that made the customer angrier. */
const FIXES = /** @type {Partial<Record<string, string>>} */ ({
  policy_recital: "skip the rules and say what you can do for them",
  off_topic: "stay with their problem",
  told_to_calm_down: "name how they feel instead of telling them to calm down",
  hold_or_transfer: "keep the call and own the fix",
  dismissive: "treat the problem as seriously as they do",
  blamed_customer: "leave blame out of it",
  rude: "stay polite, however sharp they get",
  interrupted: "let them finish before you speak",
  silence: "say something, even that you are still there",
  repeated_apology: "say sorry once, then let the fix do the talking",
  no_progress: "ask a question or offer a step, not just okay",
});

/** What to try, per good technique the caller never used. */
const TRY = /** @type {Partial<Record<string, string>>} */ ({
  apology: "say sorry for the problem early",
  empathy: "say you understand how frustrating it is",
  asked_question: "ask one real question about their problem",
  restated_problem: "say their problem back to them in your own words",
  ownership: "say that you will personally sort it out",
  concrete_step: "name one concrete next step and when it happens",
  honest_unknown: "say so when you do not know something, and promise to find out",
});

/** @param {string} name */
export const phraseFor = (name) => SIGNAL_PHRASES[/** @type {keyof typeof SIGNAL_PHRASES} */ (name)] ?? "Something else happened";

/** @param {string} outcome */
export function outcomeText(outcome) {
  switch (outcome) {
    case "resolved":
      return "Resolved. The customer is satisfied.";
    case "walked_out":
      return "The customer walked out.";
    case "timeout":
      return "Time ran out before a solution.";
    case "silent":
      return "Nobody spoke on the line, so the shift ended early.";
    default:
      return "The call ended before the debrief.";
  }
}

/**
 * The tip for next time. Derived from the evaluation only, never from a model's words: the worst moment
 * (the round after which the customer got angrier most) first, then the first good technique never used.
 *
 * @param {import("../call/debrief.js").Evaluation} evaluation
 */
export function tipFor(evaluation) {
  /** @type {string[]} */
  const parts = [];
  const worst = evaluation.worstRound;
  if (worst) {
    // Every signal that is not a good technique made the customer angrier (src/call/signals.js `GOOD_SIGNALS`).
    const bad = worst.signals.filter((name) => !GOOD_SIGNALS.includes(/** @type {any} */ (name)));
    const fix = bad.map((name) => FIXES[name]).find(Boolean);
    const what = bad.map((name) => phraseFor(name).replace(/^You /, "")).join(" and ");
    parts.push(
      `The hardest moment was round ${worst.round}${what ? `, when you ${what}` : ""}. Next time ${fix ?? "try something calmer at that point"}.`,
    );
  }
  const missing = evaluation.missingTechniques.find((name) => GOOD_SIGNALS.includes(/** @type {any} */ (name)));
  if (missing && TRY[missing]) parts.push(`You never used one technique, so try to ${TRY[missing]}.`);
  if (parts.length === 0) parts.push("A clean shift. Call again for a tougher customer.");
  return parts.join(" ");
}

/**
 * One fixed sentence per verdict name of the rewind. Never model output.
 *
 * @param {string} verdict
 */
export function rewindVerdictText(verdict) {
  switch (verdict) {
    case "better":
      return "The second try went better.";
    case "same":
      return "The second try had the same effect.";
    case "worse":
      return "The second try went worse. That is what practice is for.";
    case "silence":
      return "There was no second answer.";
    case "forgotten":
      return "The replay was stopped at your request.";
    case "hung_up":
    case "out_of_time":
    case "restart":
      return "The call ended during the replay.";
    default:
      return "The second try could not be rated.";
  }
}
