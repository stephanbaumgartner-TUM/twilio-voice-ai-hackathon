// @ts-check

// Detects, on the server, that a caller asks the supervisor to forget them. A small keyword match on the text
// of a prompt in the debrief phase: the text goes to no model, and nothing of it is logged or kept.

/** "forget me", "forget about me", "delete my data", "erase me", "remove my number" and similar. */
const FORGET_PATTERN = /\b(?:forget|delete|erase|remove|wipe)\b(?=[^.?!]{0,30}\b(?:me|my|myself|data|number|history|everything)\b)/gi;
/** "forget it" and "forget about it" mean "never mind". */
const NEVER_MIND = /^forget\s+(about\s+)?it\b/i;
/** A negation right before the verb: "don't forget me", "do not delete my data", "never forget me". */
const NEGATED = /\b(?:don['\u2019]?t|dont|do not|never|not)\s+(?:\w+\s+){0,2}$/i;

/** The key that asks to be forgotten. ConversationRelay reports it as a `dtmf` message. */
export const FORGET_KEY = "*";

/** @param {unknown} text */
export function asksToBeForgotten(text) {
  if (typeof text !== "string") return false;
  for (const match of text.matchAll(FORGET_PATTERN)) {
    if (NEVER_MIND.test(text.slice(match.index))) continue;
    if (NEGATED.test(text.slice(Math.max(0, match.index - 30), match.index))) continue;
    return true;
  }
  return false;
}
