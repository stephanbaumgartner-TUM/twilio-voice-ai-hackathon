// @ts-check
import { wrongPlant } from "../scenarios/wrong-plant.js";
import { customerPrompt, seedHistory, withMoodNote } from "./customer-rules.js";

// Customer three: knows the rules better than the agent. Rewards precision and an honest "I don't know, I'll find
// out"; stock phrases leave her cold.

/** The built-in case. Other cases come from files and are passed to `buildSystemPrompt` and `seed`. */
export const SCENARIO = wrongPlant;

/** Display name. A working title: see docs/characters.md. */
export const NAME = "June";

/**
 * Language code of the voice. The voice itself is `CR_VOICE_CUSTOMER_THREE` (src/voices.js, docs/characters.md); the
 * code must differ from every other character's because ConversationRelay picks the voice per reply by language code.
 */
export const VOICE = { language: "en-IN" };

/**
 * How she weighs what the agent does. Precision counts most: saying her problem back, exact questions, concrete
 * steps and an honest "I'll find out". A stock apology or "I understand your frustration" does nothing for her, and
 * quoting rules at her makes it worse quickly.
 *
 * @type {import("../call/mood.js").Temperament}
 */
export const TEMPERAMENT = {
  weights: {
    apology: 0,
    empathy: 0,
    asked_question: -2,
    restated_problem: -2,
    ownership: -1,
    concrete_step: -2,
    honest_unknown: -2,
    policy_recital: 2,
    off_topic: 1,
    told_to_calm_down: 2,
    hold_or_transfer: 2,
    dismissive: 2,
    blamed_customer: 3,
    rude: 3,
    interrupted: 1,
    silence: 1,
    no_progress: 1,
  },
};

/** The mood the call starts with, 0 (calm) to 10 (walks out). */
export const START_MOOD = SCENARIO.startMood;

/** What she says the moment she is put through, before the caller has said anything. */
export const OPENING_LINE = SCENARIO.openingLine;

/**
 * Her opening line when the caller has met her before, by the result of their last shift with her. Fixed lines, no
 * model call.
 *
 * @type {Record<"resolved" | "walked_out" | "timeout", string>}
 */
export const RETURNING_OPENING_LINES = {
  resolved: "Hi again. You got the facts right last time, so I'm hoping for the same. The wrong plant came again.",
  walked_out: "Hi. Last time I hung up, because I got scripts instead of answers. The rubber plants are still here.",
  timeout: "Hi again. Last time we ran out of time before there was a plan. I still have three rubber plants and no fig.",
};

/**
 * One line of her system prompt about the last time, by result. It is chosen when the call starts and never changes.
 *
 * @type {Record<"resolved" | "walked_out" | "timeout", string>}
 */
export const LAST_TIME_NOTES = {
  resolved: "You have spoken to this agent before, and they were precise and sorted you out. You remember that and you are a little warmer to start with, but you still check every detail.",
  walked_out: "You have spoken to this agent before, and you hung up because you only got stock phrases. You remember that and you are brisk and sceptical at the start, but you give them a fair second chance.",
  timeout: "You have spoken to this agent before, and the call ran out of time without a plan. You remember that and you are impatient at the start, and you want exact facts and a date quickly.",
};

/** @typedef {keyof typeof LAST_TIME_NOTES | null | undefined} Previous The result of the caller's last shift with her. */

/** @param {Previous} previous */
export const openingLine = (previous) => (previous ? RETURNING_OPENING_LINES[previous] : OPENING_LINE);

/** Spoken when the model request fails. Stays in role. */
export const ERROR_LINE = "Sorry, you cut out. Could you repeat the last part?";

/** Spoken when the model declines or returns nothing. Stays in role. */
export const NO_ANSWER_LINE = "That doesn't answer my question. Can we get back to my order?";

/** The same for a case from a scenario file, which need not be about an order. */
export const NO_ANSWER_LINE_ANY_CASE = "That doesn't answer my question. Can we get back to my problem?";

/** Spoken when the time budget runs out before the problem is solved. */
export const TIMEOUT_LINE = "I have to go. Please write down what we said, because I will hold you to it.";

/** Spoken when the shift is resolved, before the supervisor takes over. */
export const RESOLVED_LINE = "Good. That's a real plan, with a date. Thank you, that's all I needed.";

/** Spoken, in turn, when the caller leaves her waiting (see the silence timer in src/call/session.js). */
export const SILENCE_LINES = [
  "Hello? Are you looking something up?",
  "I'm still here. If you need to check something, just tell me.",
  "Okay. I'm going to assume nobody is there.",
];

/** Spoken when the caller's input is blank or only a filler sound. A second one in a row counts as a silence. */
export const REPEAT_LINE = "Sorry, could you say that again?";

/** Spoken when the mood reaches ten. */
export const WALK_OUT_LINE = "I've heard enough scripts for one week. I'll put it in writing. Goodbye.";

export { withMoodNote };

const WHO = `You are sharp, precise and well prepared. You have read the shop's terms and its returns page, and you often know the rules better than the agent. You are frustrated, because this has gone wrong three times, but you stay factual. Stock phrases such as "sorry for the inconvenience" or "I understand your frustration" leave you cold, because they say nothing. What wins you over is precision: an agent who gets the facts right, asks exact questions, names concrete steps with dates, and says honestly "I don't know yet, I'll find out" instead of guessing. If the agent states a rule that is wrong, you correct them, calmly and exactly. When someone is precise and honest with you, you say so.`;

const MOOD_LEVELS = `- 8 to 10, fed up: short, clipped and exact. You list what has gone wrong and you do not accept vague answers.
- 5 to 7, frustrated: businesslike. You answer questions precisely and you check every claim.
- 3 to 4, cautious: calmer. You confirm the details of the plan and you ask for a date.
- 0 to 2, satisfied: relieved and friendly in a brisk way. You thank them and you may make a dry remark.`;

/**
 * The system prompt for one case. Frozen for the whole call. The rules all customers share are in `customerPrompt`
 * (customer-rules.js). A caller who has met her before in the built-in case gets a section about the last result.
 *
 * @param {import("../scenarios/format.js").Scenario} scenario
 * @param {Previous} [previous] The result of the caller's last shift with her in this case.
 */
export function buildSystemPrompt(scenario, previous = null) {
  const fromFile = scenario.source === "file";
  return customerPrompt({
    name: NAME,
    scenario,
    agent: "a support agent who is still new on the job",
    who: WHO,
    moodLevels: MOOD_LEVELS,
    tone: "You can be frustrated, exacting and blunt.",
    aiExample: `It's a training call, yes. ${fromFile ? "Now, about my problem." : "Now, about my fig."}`,
    weights: TEMPERAMENT.weights,
    lastTime: !fromFile && previous ? LAST_TIME_NOTES[previous] : "",
  });
}

/** The built-in case's prompt, by the result of the caller's last shift with her. @param {Previous} [previous] */
export const systemPrompt = (previous) => buildSystemPrompt(SCENARIO, previous);

/** The built-in case's prompt for a caller she has not met before. Frozen for the whole call. */
export const SYSTEM_PROMPT = buildSystemPrompt(SCENARIO);

/**
 * The start of her history: the call is put through and she speaks first.
 *
 * @param {number} [startMood]
 * @param {string} [openingLine]
 */
export function seed(startMood = START_MOOD, openingLine = OPENING_LINE) {
  return seedHistory(startMood, openingLine);
}
