// @ts-check
import { DEFAULT_TEMPERAMENT } from "./mood.js";
import { GOOD_SIGNALS, MODEL_SIGNAL_NAMES } from "./signals.js";

// The evaluation of a finished shift and the message that asks the supervisor to debrief it.
// Both are numbers, round numbers and signal names. Nothing the caller said ever gets in here.

/** @typedef {import("./mood.js").Signal} Signal */

/**
 * One customer turn of the shift.
 *
 * @typedef {object} EvaluatedRound
 * @property {number} round 1-based number of the customer turn. A silence is a turn too.
 * @property {number} moodBefore
 * @property {number} moodAfter
 * @property {number} change `moodAfter - moodBefore`. Negative: the customer calmed down.
 * @property {Signal[]} signals The signals that counted in this turn.
 * @property {boolean} silence The caller said nothing and the server counted a `silence` turn.
 */

/**
 * The structured evaluation of a shift. A plain object, so the shift report and the caller memory can use it.
 *
 * @typedef {object} Evaluation
 * @property {import("./mood.js").Outcome} outcome
 * @property {number} startMood
 * @property {number} endMood
 * @property {number[]} moodCurve Mood after each customer turn.
 * @property {number} rounds Number of customer turns.
 * @property {Record<string, number>} signals How often each signal counted.
 * @property {EvaluatedRound | null} bestRound The turn with the biggest drop of the mood (earliest on a tie), or null if the mood never dropped.
 * @property {EvaluatedRound | null} worstRound The turn with the biggest rise of the mood (earliest on a tie), or null if it never rose.
 * @property {string[]} missingTechniques Good techniques that never counted: the model signals that calm this customer.
 */

/**
 * The good techniques for a customer: the model signals its weight table counts as calming, in the order of
 * src/call/signals.js.
 *
 * @param {import("./mood.js").Temperament} [temperament]
 * @returns {Signal[]}
 */
export function goodTechniques(temperament = DEFAULT_TEMPERAMENT) {
  return MODEL_SIGNAL_NAMES.filter((name) => (temperament.weights[name] ?? 0) < 0);
}

/**
 * @param {import("./mood.js").MoodState} state
 * @param {import("./mood.js").Outcome} outcome
 * @param {import("./mood.js").Temperament} [temperament] The customer's weights, for the techniques never used.
 * @returns {Evaluation}
 */
export function evaluateShift(state, outcome, temperament = DEFAULT_TEMPERAMENT) {
  /** @type {EvaluatedRound[]} */
  const rounds = state.rounds.map((round, index) => ({
    round: index + 1,
    moodBefore: state.curve[index] ?? state.mood,
    moodAfter: state.curve[index + 1] ?? state.mood,
    change: round.change,
    signals: [...round.signals],
    silence: round.signals.includes("silence"),
  }));
  /** @type {EvaluatedRound | null} */
  let bestRound = null;
  /** @type {EvaluatedRound | null} */
  let worstRound = null;
  for (const round of rounds) {
    if (round.change < (bestRound?.change ?? 0)) bestRound = round;
    if (round.change > (worstRound?.change ?? 0)) worstRound = round;
  }
  return {
    outcome,
    startMood: state.curve[0] ?? state.mood,
    endMood: state.mood,
    moodCurve: state.curve.slice(1),
    rounds: rounds.length,
    signals: Object.fromEntries(Object.entries(state.counted).filter(([, count]) => (count ?? 0) > 0)),
    bestRound,
    worstRound,
    missingTechniques: goodTechniques(temperament).filter((name) => (state.counted[name] ?? 0) === 0),
  };
}

/** @param {EvaluatedRound | null} round */
function describeRound(round) {
  if (!round) return "none";
  const kind = round.silence ? " (the caller was silent)" : "";
  return `reply ${round.round}${kind}, mood ${round.moodBefore} to ${round.moodAfter}, signals: ${round.signals.join(", ") || "none"}`;
}

/** Sent with every debrief request: the supervisor only has these facts, so she may only talk about them. */
export const GROUNDING_RULE =
  "Only name techniques and moments that appear in the facts above. Never invent events, never say the caller did something that is not listed.";

/** Added when no good technique counted at all: she says so kindly instead of praising something that did not happen. */
export const NOTHING_WORKED =
  "No good technique counted in this shift. Say so kindly, do not praise a technique, and give the one tip.";

/**
 * Added when the caller insulted the customer: she names it plainly and makes it the tip, instead of the
 * no-blame tone a walk-out otherwise gets.
 */
export const RUDE_CALLER =
  "The caller was rude to the customer. Say plainly and calmly that insulting a customer is never okay, however the customer behaves, and make that the tip. Do not joke about it.";

/**
 * One factual line at the end of the debrief request: whether an offer to replay the worst moment follows her closing. Not a change of
 * her system prompt, only a fact of this shift, so that her closing does not say goodbye when the call goes on.
 */
export const OFFER_FOLLOWS = "after your closing: a replay offer follows, so do not say goodbye or invite another call.";
export const NO_OFFER_FOLLOWS = "after your closing: nothing is offered, only the shift code follows.";

/**
 * The message that asks the supervisor for the debrief. The first four lines are read by `parseShift`
 * in eval/live-call.js, so their format is fixed.
 *
 * @param {Evaluation} evaluation
 * @param {string} [customer] The customer's name, so the supervisor names the right person. Next to last line, if given.
 * @param {boolean} [offer] Whether the rewind offer follows her closing. Given: the last line says so. Omitted: no such line.
 */
export function debriefRequest(evaluation, customer, offer) {
  const counted = Object.entries(evaluation.signals)
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
  const worked = GOOD_SIGNALS.filter((name) => (evaluation.signals[name] ?? 0) > 0);
  const rude = (evaluation.signals.rude ?? 0) > 0;
  return `[shift over]
outcome: ${evaluation.outcome}
mood: ${evaluation.startMood} at start, ${evaluation.endMood} at end
mood curve: ${evaluation.moodCurve.join(", ") || "none"}
signals: ${counted || "none"}
replies: ${evaluation.rounds}
best moment: ${describeRound(evaluation.bestRound)}
worst moment: ${describeRound(evaluation.worstRound)}
techniques never used: ${evaluation.missingTechniques.join(", ") || "none"}
techniques that counted: ${worked.join(", ") || "none"}
${GROUNDING_RULE}${worked.length ? "" : `\n${NOTHING_WORKED}`}${rude ? `\n${RUDE_CALLER}` : ""}${customer ? `\ncustomer: ${customer}` : ""}${offer === undefined ? "" : `\n${offer ? OFFER_FOLLOWS : NO_OFFER_FOLLOWS}`}`;
}
