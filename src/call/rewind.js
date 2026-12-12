// @ts-check
import { applyTurn } from "./mood.js";

// The rewind after the debrief: pure helpers. The caller may play the worst moment of the shift once more (docs/architecture.md,
// "Rewind"). The session (session.js) owns the phases and the timers; nothing here reads a clock or logs.

/**
 * What the session records per customer round while the shift runs, because rounds and history turns are not one to one.
 * Numbers only.
 *
 * @typedef {object} RoundRecord
 * @property {number | null} userIndex Index of the user message the round answers in the customer's history. `null` for a silence round.
 * @property {boolean} late Whether the late weighting applied to the round.
 * @property {number} emptyTurns The no-progress counter before the round.
 */

/** @typedef {"better" | "same" | "worse" | "unknown" | "silence"} Verdict */

/**
 * @typedef {object} RewindResult
 * @property {number} round The worst round, 1-based.
 * @property {number} firstChange
 * @property {number | null} secondChange `null` when the replay gave no usable answer.
 * @property {string} verdict `Verdict`, `forgotten`, `hung_up`, `out_of_time` or `restart`.
 */

/** Spoken answers that accept the offer. Matched against the whole answer (see `isRewindYes`). */
const YES_PHRASES = new Set(["let's go", "go ahead"]);
/** Words that may stand with a yes without changing it. */
const POLITE_WORDS = new Set(["please", "thanks"]);
const YES_WORDS = new Set(["yes", "yeah", "yep", "sure", "one", "1"]);
const NO_PHRASES = new Set(["no", "nope"]);

/** @param {string} text */
function normalize(text) {
  return text
    .toLowerCase()
    .replace(/’/g, "'")
    .trim()
    .replace(/[\s.!?,;:]+$/g, "")
    .replace(/\s+/g, " ");
}

/**
 * Whether a prompt accepts the rewind offer: at most four words after trimming and dropping trailing punctuation, and one of
 * `yes`, `yeah`, `yep`, `sure`, `let's go`, `go ahead`, `one`, `1`, optionally with "please" or "thanks" and repeated yes words
 * ("yeah sure"). "okay", "ok", "mhm" and "uh-huh" do not count: they are too often a reaction to the feedback.
 *
 * @param {unknown} text
 */
export function isRewindYes(text) {
  if (typeof text !== "string") return false;
  const tokens = normalize(text).replace(/[.!?,;:]/g, " ").split(" ").filter(Boolean);
  if (tokens.length === 0 || tokens.length > 4) return false;
  const core = tokens.filter((word) => !POLITE_WORDS.has(word));
  if (core.length === 0) return false;
  // Any run of yes words and the two phrases ("yeah sure", "yes one", "yeah let's go").
  for (let i = 0; i < core.length; ) {
    if (YES_PHRASES.has(`${core[i]} ${core[i + 1]}`)) i += 2;
    else if (YES_WORDS.has(/** @type {string} */ (core[i]))) i += 1;
    else return false;
  }
  return true;
}

/** Whether a prompt declines the offer: `no` or `nope`. Anything else that is not a yes is ignored until the window ends. @param {unknown} text */
export function isRewindNo(text) {
  return typeof text === "string" && NO_PHRASES.has(normalize(text));
}

/**
 * Which signals a customer reply counts, and the new no-progress counter. A turn in which nothing counted (a caller who only said
 * "okay"), by a valid stage line, with nothing measured by the server, is an empty turn; the second one in a row counts as
 * `no_progress`. The same rule for a customer round and for the replay.
 *
 * @param {object} options
 * @param {import("./mood.js").MoodState} options.state
 * @param {readonly string[]} options.signals What the model reported.
 * @param {boolean} options.wellFormed The reply had a valid stage line.
 * @param {number} options.serverCount How many signals the server measured for this turn.
 * @param {number} options.emptyTurns The counter before this turn.
 * @param {boolean} options.late
 * @param {import("./mood.js").Temperament} options.temperament
 * @returns {{ signals: readonly string[], emptyTurns: number }}
 */
export function chooseSignals({ state, signals, wellFormed, serverCount, emptyTurns, late, temperament }) {
  const counts = applyTurn(state, signals, { late, temperament }).rounds.at(-1);
  const nothingCounted = (counts?.signals.length ?? 0) === 0 && serverCount === 0;
  let next = emptyTurns;
  if (!nothingCounted) next = 0;
  else if (wellFormed) next++;
  return { signals: nothingCounted && wellFormed && next >= 2 ? ["no_progress"] : signals, emptyTurns: next };
}

/**
 * The mood state the replay starts from: the mood before the worst round, with the signals of all earlier rounds counted, so
 * the cap per calming signal and repeated apologies behave as they did the first time.
 *
 * @param {import("./mood.js").MoodState} shift The shift's final state.
 * @param {import("./debrief.js").EvaluatedRound} worst
 * @returns {import("./mood.js").MoodState}
 */
export function replayMood(shift, worst) {
  /** @type {import("./mood.js").MoodState["counted"]} */
  const counted = {};
  for (const round of shift.rounds.slice(0, worst.round - 1)) {
    for (const name of round.signals) counted[name] = (counted[name] ?? 0) + 1;
  }
  return { mood: worst.moodBefore, turns: 0, curve: [worst.moodBefore], counted, rounds: [] };
}

/**
 * @param {number} firstChange The worst round's change.
 * @param {number | null} secondChange The replay turn's change, or `null` when the reply gave no usable stage line.
 * @returns {Verdict}
 */
export function compareChanges(firstChange, secondChange) {
  if (secondChange === null) return "unknown";
  if (secondChange < firstChange) return "better";
  return secondChange === firstChange ? "same" : "worse";
}

/**
 * The text of a history message that the caller heard: string content, or the text blocks of block content.
 *
 * @param {string | readonly { type: string, text?: string }[]} content
 */
export function textOfContent(content) {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}
