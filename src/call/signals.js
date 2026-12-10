// @ts-check

// The signals the customer model may report in its stage line, and what each one means.
// The mood engine (src/call/mood.js) turns them into numbers; the model never sees those numbers.
// `interrupted` and `silence` are measured by the server and are not listed here. Each customer lists only the signals of
// its own weight table in its prompt (src/characters/), so a signal one customer does not weigh is never asked of her.

/** @typedef {keyof typeof MODEL_SIGNALS} ModelSignal */

export const MODEL_SIGNALS = /** @type {const} */ ({
  apology: "The agent apologised for the problem or for how it was handled.",
  empathy: "The agent acknowledged how you feel, for example that this is frustrating or disappointing.",
  asked_question: "The agent asked a real question about your situation in order to understand or solve it.",
  restated_problem: "The agent said your problem back to you in their own words, and got it right.",
  ownership: "The agent took personal responsibility for fixing it, for example \"I will sort this out for you\".",
  concrete_step: "The agent offered or committed to a specific action, clear enough that you know what happens next.",
  honest_unknown:
    "The agent said honestly that they did not know something yet and promised to find out, instead of guessing or reaching for a stock phrase.",
  policy_recital: "The agent quoted rules, policy, terms or \"the system\" instead of helping.",
  off_topic: "The agent talked about something that has nothing to do with your problem.",
  told_to_calm_down: "The agent told you to calm down, relax, or not to be upset.",
  hold_or_transfer:
    "The agent put you on hold, tried to pass you to someone else, or told you to call or write somewhere else.",
  dismissive: "The agent played the problem down, for example \"it is just a plant\" or \"these things happen\".",
  blamed_customer: "The agent suggested that the problem is your fault.",
  rude: "The agent insulted you, mocked you, swore, or was openly hostile.",
});

/** @type {ModelSignal[]} */
export const MODEL_SIGNAL_NAMES = /** @type {ModelSignal[]} */ (Object.keys(MODEL_SIGNALS));

/**
 * The stage line the customer writes as the very first line of every reply,
 * for example `[signals: apology, restated_problem]` or `[signals: none]`.
 */
export const STAGE_LINE_PATTERN = /^\[signals: (none|[a-z_]+(?:, [a-z_]+)*)\]$/;

/** Model signals that calm the customer down. Every other model signal makes her angrier. */
export const GOOD_SIGNALS = /** @type {ModelSignal[]} */ ([
  "apology",
  "empathy",
  "asked_question",
  "restated_problem",
  "ownership",
  "concrete_step",
  "honest_unknown",
]);
