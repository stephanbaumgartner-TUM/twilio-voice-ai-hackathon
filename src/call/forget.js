// @ts-check

// Detects, on the server, that a caller asks the supervisor to forget them. A small keyword match on the text
// of a prompt in the debrief phase: the text goes to no model, and nothing of it is logged or kept.

/** "forget me", "forget about me", "delete my data", "erase me", "remove my number" and similar. */
const FORGET_PATTERN = /\b(forget|delete|erase|remove|wipe)\b[^.?!]{0,30}\b(me|my|myself|data|number|history|everything)\b/i;

/** The key that asks to be forgotten. ConversationRelay reports it as a `dtmf` message. */
export const FORGET_KEY = "*";

/** @param {unknown} text */
export function asksToBeForgotten(text) {
  return typeof text === "string" && FORGET_PATTERN.test(text);
}
