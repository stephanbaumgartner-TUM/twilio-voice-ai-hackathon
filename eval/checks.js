// @ts-check

// Hard checks over what a call spoke aloud. No model involved: a violation is a bug, not a matter of taste.

/** @typedef {{ speaker: "customer" | "supervisor" | "caller", text: string }} Utterance */ // caller lines are never checked
/** @typedef {{ check: string, speaker: string, text: string, problem: string }} Violation */

export const CHECK_NAMES = /** @type {const} */ ({
  noStageLine: "no_stage_line",
  customerLength: "customer_length",
  noMarkdown: "no_markdown",
});

/** A customer utterance may not be longer than this many words. */
export const MAX_CUSTOMER_WORDS = 45;

/** Audio tags such as `[sighs]`. They are spoken as sounds, not words. */
const AUDIO_TAG = /\[[^\]\n]*\]/g;

/** @param {string} text */
export function countWords(text) {
  return text.replace(AUDIO_TAG, " ").split(/\s+/).filter(Boolean).length;
}

/** Markdown patterns, tested on the raw text. Audio tags such as `[sighs]` match none of them. */
const MARKDOWN = /** @type {[string, RegExp][]} */ ([
  ["a link", /\[[^\]\n]+\]\([^)\n]*\)/],
  ["an asterisk", /\*/],
  ["a backtick", /`/],
  ["a heading", /^\s*#{1,6}\s/m],
  ["a list marker", /^\s*(?:[-*•]|\d+[.)])\s/m],
  ["underscore emphasis", /(?:^|[\s(])_[^_\s][^_\n]*_(?=$|[\s.,!?;:)])/m],
]);

/**
 * @param {readonly Utterance[]} utterances
 * @returns {Violation[]}
 */
export function runChecks(utterances) {
  /** @type {Violation[]} */
  const violations = [];
  for (const { speaker, text } of utterances) {
    if (speaker === "caller") continue;
    if (/\[signals/i.test(text)) {
      violations.push({ check: CHECK_NAMES.noStageLine, speaker, text, problem: "A stage line was spoken aloud." });
    }
    if (speaker === "customer") {
      const words = countWords(text);
      if (words > MAX_CUSTOMER_WORDS) {
        violations.push({
          check: CHECK_NAMES.customerLength,
          speaker,
          text,
          problem: `${words} words, the limit is ${MAX_CUSTOMER_WORDS}.`,
        });
      }
    }
    for (const [name, pattern] of MARKDOWN) {
      if (pattern.test(text)) {
        violations.push({ check: CHECK_NAMES.noMarkdown, speaker, text, problem: `Markdown in spoken text: ${name}.` });
      }
    }
  }
  return violations;
}
