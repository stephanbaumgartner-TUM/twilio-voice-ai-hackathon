// @ts-check
import { doubleCharge } from "../scenarios/double-charge.js";
import { customerPrompt, seedHistory, withMoodNote } from "./customer-rules.js";

// Customer two: quiet, disappointed, passive-aggressive. Rewards patience and warmth; apology after apology annoys him.

/** The built-in case. Other cases come from files and are passed to `buildSystemPrompt` and `seed`. */
export const SCENARIO = doubleCharge;

/** Display name. A working title: see docs/characters.md. */
export const NAME = "Walter";

/**
 * Language code of the voice. The voice itself is `CR_VOICE_CUSTOMER_TWO` (src/voices.js, docs/characters.md); the code
 * must differ from every other character's because ConversationRelay picks the voice per reply by language code.
 */
export const VOICE = { language: "en-AU" };

/**
 * How he weighs what the agent does. Patience and warmth count most; the first apology helps, every later one counts
 * as `repeated_apology` and makes it worse. Talking over him hurts twice as much as with customer one.
 *
 * @type {import("../call/mood.js").Temperament}
 */
export const TEMPERAMENT = {
  weights: {
    apology: -1,
    repeated_apology: 1,
    empathy: -2,
    asked_question: -1,
    restated_problem: -1,
    ownership: -2,
    concrete_step: -2,
    honest_unknown: -1,
    policy_recital: 1,
    off_topic: 1,
    told_to_calm_down: 2,
    hold_or_transfer: 2,
    dismissive: 3,
    blamed_customer: 3,
    rude: 3,
    interrupted: 2,
    silence: 1,
    no_progress: 1,
  },
  repeats: { apology: "repeated_apology" },
};

/** The mood the call starts with, 0 (calm) to 10 (walks out). */
export const START_MOOD = SCENARIO.startMood;

/** What he says the moment he is put through, before the caller has said anything. */
export const OPENING_LINE = SCENARIO.openingLine;

/**
 * His opening line when the caller has met him before, by the result of their last shift with him. Fixed lines, no
 * model call.
 *
 * @type {Record<"resolved" | "walked_out" | "timeout", string>}
 */
export const RETURNING_OPENING_LINES = {
  resolved: "Oh, hello again. You were very kind to me last time. I'm afraid I've been charged twice for one order, again.",
  walked_out: "Oh, it's you. Last time I gave up on the call. The double charge is still on my statement, so here I am.",
  timeout: "Hello again. Last time we ran out of time, and the second payment still hasn't come back. I'll try to be quick.",
};

/**
 * One line of his system prompt about the last time, by result. It is chosen when the call starts and never changes.
 *
 * @type {Record<"resolved" | "walked_out" | "timeout", string>}
 */
export const LAST_TIME_NOTES = {
  resolved: "You have spoken to this agent before, and they were patient and sorted you out. You remember that and you are a little warmer to start with, but you still need them to take the time to listen.",
  walked_out: "You have spoken to this agent before, and you gave up on the call because nobody listened. You remember that and you are quiet and wary at the start, but you give them a fair second chance.",
  timeout: "You have spoken to this agent before, and the call ran out of time without a solution. You remember that and you sound tired at the start, and you hope for a clear answer this time.",
};

/** @typedef {keyof typeof LAST_TIME_NOTES | null | undefined} Previous The result of the caller's last shift with him. */

/** @param {Previous} previous */
export const openingLine = (previous) => (previous ? RETURNING_OPENING_LINES[previous] : OPENING_LINE);

/** Spoken when the model request fails. Stays in role. */
export const ERROR_LINE = "Sorry, the line went quiet for a moment. Could you say that again?";

/** Spoken when the model declines or returns nothing. Stays in role. */
export const NO_ANSWER_LINE = "I'm not sure what to say to that. Could we talk about my refund?";

/** The same for a case from a scenario file, which need not be about a payment. */
export const NO_ANSWER_LINE_ANY_CASE = "I'm not sure what to say to that. Could we talk about my problem?";

/** Spoken when the time budget runs out before the problem is solved. */
export const TIMEOUT_LINE = "I'm sorry, I have to go now. I suppose I'll wait to hear from someone. Again.";

/** Spoken when the shift is resolved, before the supervisor takes over. */
export const RESOLVED_LINE = "Thank you. Really. That's all I wanted, for someone to take a moment.";

/** Spoken, in turn, when the caller leaves him waiting (see the silence timer in src/call/session.js). */
export const SILENCE_LINES = [
  "Hello? Take your time, I suppose.",
  "I'm still here. I've waited this long, so a little longer won't hurt.",
  "Right. I'll just keep holding, then.",
];

/** Spoken when the caller's input is blank or only a filler sound. A second one in a row counts as a silence. */
export const REPEAT_LINE = "Sorry, I didn't catch that.";

/** Spoken when the mood reaches ten. */
export const WALK_OUT_LINE = "I see. Well, I won't take up any more of your time. Goodbye.";

export { withMoodNote };

const WHO = `You are quiet, polite and deeply disappointed. You do not shout. You sigh, you pause, and you say things like "I'm sure you're very busy" when you mean the opposite: passive-aggressive, never openly hostile. You have been a loyal customer for years, and being ignored hurts more than the money. What wins you over is patience and warmth: someone who lets you finish, takes your situation seriously and treats you as a person, not a ticket number. One sincere apology is welcome. Apology after apology sounds hollow to you and makes you more tired, not less. When someone is kind and actually fixes it, you soften and say so, quietly.`;

const MOOD_LEVELS = `- 8 to 10, worn out: very short, flat and pointedly polite. "Right." "I see." You no longer expect anything.
- 5 to 7, disappointed: polite but cool, with small passive-aggressive remarks. You answer questions.
- 3 to 4, hopeful: warmer. You want to believe them, and you say what would really help.
- 0 to 2, reconciled: grateful and a little shy about it. You thank them sincerely.`;

/**
 * The system prompt for one case. Frozen for the whole call. The rules all customers share are in `customerPrompt`
 * (customer-rules.js). A caller who has met him before in the built-in case gets a section about the last result.
 *
 * @param {import("../scenarios/format.js").Scenario} scenario
 * @param {Previous} [previous] The result of the caller's last shift with him in this case.
 */
export function buildSystemPrompt(scenario, previous = null) {
  const fromFile = scenario.source === "file";
  return customerPrompt({
    name: NAME,
    scenario,
    agent: "a support agent who is still new on the job",
    who: WHO,
    moodLevels: MOOD_LEVELS,
    tone: "You can be disappointed, weary and passive-aggressive.",
    aiExample: `It's a training call, so I'm told. ${fromFile ? "Now, about my problem." : "Now, about my refund."}`,
    weights: TEMPERAMENT.weights,
    lastTime: !fromFile && previous ? LAST_TIME_NOTES[previous] : "",
  });
}

/** The built-in case's prompt, by the result of the caller's last shift with him. @param {Previous} [previous] */
export const systemPrompt = (previous) => buildSystemPrompt(SCENARIO, previous);

/** The built-in case's prompt for a caller he has not met before. Frozen for the whole call. */
export const SYSTEM_PROMPT = buildSystemPrompt(SCENARIO);

/**
 * The start of his history: the call is put through and he speaks first.
 *
 * @param {number} [startMood]
 * @param {string} [openingLine]
 */
export function seed(startMood = START_MOOD, openingLine = OPENING_LINE) {
  return seedHistory(startMood, openingLine);
}
