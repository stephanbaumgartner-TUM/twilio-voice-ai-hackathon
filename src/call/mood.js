// @ts-check
// The mood rules. Pure functions: no clock, no randomness, no side effects. Every function returns
// new values and never changes its arguments. Only the signals in RULES move the mood; nothing the
// caller says can set it, because the model only reports signals and this file turns them into numbers.

/** @typedef {import("./signals.js").ModelSignal | "interrupted" | "silence" | "repeated_apology" | "no_progress"} Signal */

/**
 * How one customer character weighs the signals: data, read by the generic engine below. Each customer module
 * (src/characters/customer-*.js) has its own. No customer is special-cased in code.
 *
 * @typedef {object} Temperament
 * @property {Partial<Record<Signal, number>>} weights The effect of every signal this customer reacts to. Negative calms.
 *   A signal that is not in the table is ignored. A calming signal counts at most `MAX_CALMING_COUNT` times per call.
 * @property {Partial<Record<Signal, Signal>>} [repeats] From its second time on, a signal counts as another one: for
 *   example `{ apology: "repeated_apology" }` for a customer whom a second apology annoys. The other signal needs a weight.
 */
/** @typedef {"resolved" | "walked_out" | "timeout"} Outcome */

/**
 * @typedef {object} MoodState
 * @property {number} mood Current mood, 0 (calm) to 10 (walks out).
 * @property {number} turns Customer turns so far.
 * @property {number[]} curve The mood at the start and after each turn, so `curve[0]` is the start mood.
 * @property {Partial<Record<Signal, number>>} counted How often each signal counted, for the debrief.
 * @property {Round[]} rounds One entry per customer turn, in order, for the debrief.
 */

/**
 * What one customer turn did. Names and numbers only, never words.
 *
 * @typedef {object} Round
 * @property {Signal[]} signals The signals that counted this turn (ignored and repeated ones are left out).
 * @property {number} change The mood change that was applied, after the limit per turn and the clamp to 0..10.
 */

export const MIN_MOOD = 0;
export const MAX_MOOD = 10;
/**
 * The mood changes by at most this much in one turn, in either direction. Two, so that one bad sentence
 * from the start mood of seven does not end the shift, and a perfect first answer does not win it in two turns.
 */
export const MAX_CHANGE_PER_TURN = 2;
/** The same calming signal counts at most this often per call. */
export const MAX_CALMING_COUNT = 2;
/** `outcome` defaults: the shift times out after this many customer turns or this much time. */
export const DEFAULT_MAX_TURNS = 9;
export const DEFAULT_MAX_ELAPSED_MS = 135_000;
/**
 * From this point of the customer phase on, the customer is a little more forgiving, so that even a call that
 * started badly can arc towards a resolution before the budget ends (a first-time caller gets three minutes in all).
 */
export const LATE_FROM_MS = 100_000;
/** Late in the call every calming signal calms this much more. The limit per turn still applies. */
export const LATE_CALMING_BONUS = 1;
/** The mood at or below which a shift can be resolved. */
export const RESOLVED_MOOD = 2;
/**
 * A shift is also resolved when the mood has stayed at or below this for two turns in a row after a concrete step.
 * Each calming signal counts only twice, so an agent who has already done everything right can otherwise get stuck
 * one point above RESOLVED_MOOD until the time runs out. The first live run showed exactly that.
 */
export const SETTLED_MOOD = 3;

/** The effect of every signal on the mood for customer one (Dana), the first weight table. Negative calms. */
export const RULES = /** @type {const} */ ({
  apology: -1,
  empathy: -1,
  asked_question: -1,
  restated_problem: -2,
  ownership: -2,
  concrete_step: -2,
  policy_recital: 1,
  off_topic: 1,
  told_to_calm_down: 2,
  hold_or_transfer: 2,
  dismissive: 2,
  blamed_customer: 3,
  rude: 3,
  interrupted: 1, // measured by the server
  silence: 1, // measured by the server
  no_progress: 1, // derived by the server: a turn in which the caller did nothing that counts (just "okay")
});

/** Customer one's temperament: her weights are `RULES`, nothing repeats as another signal. @type {Temperament} */
export const DEFAULT_TEMPERAMENT = { weights: RULES };

/**
 * Signals the server measures or derives itself. A model must not be able to report them. `repeated_apology` is what an
 * apology becomes from its second time on for a customer whose temperament says so (`repeats`). `no_progress` is added by
 * the session to a customer turn in which the model reported no signal at all and the server measured none (a caller who
 * only says "okay" or "I don't know"); it raises the mood a little, so a passive caller cannot leave the mood flat.
 */
export const SERVER_SIGNALS = /** @type {Signal[]} */ (["interrupted", "silence", "repeated_apology", "no_progress"]);

/** @param {number} value @param {number} min @param {number} max */
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * @param {number} startMood The scenario's starting mood. Clamped to 0..10.
 * @returns {MoodState}
 */
export function initialMood(startMood) {
  const mood = clamp(Math.round(Number.isFinite(startMood) ? startMood : 0), MIN_MOOD, MAX_MOOD);
  return { mood, turns: 0, curve: [mood], counted: {}, rounds: [] };
}

/**
 * Applies one customer turn.
 *
 * Model signals and server signals (`interrupted`, `silence`) go into the same list.
 * Names that are not in the weights of the temperament are ignored and a name that appears twice counts once.
 * A calming signal that already counted twice is ignored. The sum of the turn is limited
 * to two points in either direction. Late in the call (`late`, decided by the caller of this function, because
 * this file reads no clock) calming signals weigh `LATE_CALMING_BONUS` more. The weights come from the customer's
 * temperament; the default is customer one's (`RULES`).
 *
 * @param {MoodState} state
 * @param {readonly string[]} signals
 * @param {object} [options]
 * @param {boolean} [options.late] The call is in its last stretch (see `LATE_FROM_MS`).
 * @param {Temperament} [options.temperament] How this customer weighs the signals.
 * @returns {MoodState}
 */
export function applyTurn(state, signals, { late = false, temperament = DEFAULT_TEMPERAMENT } = {}) {
  const { weights, repeats = {} } = temperament;
  const counted = { ...state.counted };
  /** @type {Signal[]} */
  const used = [];
  let sum = 0;
  for (const reported of new Set(signals)) {
    if (typeof reported !== "string" || !Object.hasOwn(weights, reported)) continue;
    const said = /** @type {Signal} */ (reported);
    const again = repeats[said];
    const name = again && (counted[said] ?? 0) > 0 ? again : said;
    const weight = weights[name];
    // A weight of zero does nothing for this customer, so it is no technique that counted (report, debrief).
    if (weight === undefined || weight === 0) continue;
    if (weight < 0 && (counted[name] ?? 0) >= MAX_CALMING_COUNT) continue;
    counted[name] = (counted[name] ?? 0) + 1;
    used.push(name);
    sum += weight < 0 && late ? weight - LATE_CALMING_BONUS : weight;
  }
  const change = clamp(sum, -MAX_CHANGE_PER_TURN, MAX_CHANGE_PER_TURN);
  const mood = clamp(state.mood + change, MIN_MOOD, MAX_MOOD);
  const rounds = [...state.rounds, { signals: used, change: mood - state.mood }];
  return { mood, turns: state.turns + 1, curve: [...state.curve, mood], counted, rounds };
}

/**
 * The outcome of the shift so far, or `null` while it goes on.
 * `walked_out` and `resolved` are checked before `timeout`, so a shift that is won on the last turn is won.
 *
 * @param {MoodState} state
 * @param {object} [limits]
 * @param {number} [limits.elapsedMs] Time since the customer started talking.
 * @param {number} [limits.maxTurns]
 * @param {number} [limits.maxElapsedMs]
 * @returns {Outcome | null}
 */
export function outcome(
  state,
  { elapsedMs = 0, maxTurns = DEFAULT_MAX_TURNS, maxElapsedMs = DEFAULT_MAX_ELAPSED_MS } = {},
) {
  if (state.mood >= MAX_MOOD) return "walked_out";
  const concrete = (state.counted.concrete_step ?? 0) > 0;
  if (concrete && state.mood <= RESOLVED_MOOD) return "resolved";
  const [before, last] = state.curve.slice(-2);
  if (concrete && state.curve.length > 2 && (before ?? 11) <= SETTLED_MOOD && (last ?? 11) <= SETTLED_MOOD) return "resolved";
  if (state.turns >= maxTurns || elapsedMs >= maxElapsedMs) return "timeout";
  return null;
}
