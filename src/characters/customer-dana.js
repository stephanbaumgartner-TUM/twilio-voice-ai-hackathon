// @ts-check
import { RULES } from "../call/mood.js";
import { lateDelivery } from "../scenarios/late-delivery.js";
import { customerPrompt, seedHistory, withMoodNote } from "./customer-rules.js";

// Customer one: fast, sarcastic, but fair. Rewards an agent who takes ownership.

/** The built-in case. Other cases come from files and are passed to `buildSystemPrompt` and `seed`. */
export const SCENARIO = lateDelivery;
const scenario = SCENARIO;

/** Display name. A working title: see docs/characters.md. */
export const NAME = "Dana";

/**
 * Language code of the voice. The voice itself is `CR_VOICE_CUSTOMER` (src/voices.js, docs/characters.md); the code must
 * differ from every other character's because ConversationRelay picks the voice per reply by language code.
 */
export const VOICE = { language: "en-US" };

/** The mood the call starts with, 0 (calm) to 10 (walks out). */
export const START_MOOD = scenario.startMood;

/** What she says the moment she is put through, before the caller has said anything. */
export const OPENING_LINE = scenario.openingLine;

/**
 * Her opening line when the caller has met her before, by the result of their last shift with her.
 * Fixed lines, no model call.
 *
 * @type {Record<"resolved" | "walked_out" | "timeout", string>}
 */
export const RETURNING_OPENING_LINES = {
  resolved: "Oh, it's you again. You helped me last time, so I hope you can do it twice. My express order is late, again.",
  walked_out: "You again? Last time I hung up on you, and my sister's present still hasn't shown up. Let's try this properly.",
  timeout: "Oh good, it's you. Last time we ran out of time, and the express delivery still hasn't arrived. I'm still waiting.",
};

/**
 * One line of her system prompt about the last time, by result. It is chosen when the call starts and never changes.
 *
 * @type {Record<"resolved" | "walked_out" | "timeout", string>}
 */
export const LAST_TIME_NOTES = {
  resolved: "You have spoken to this agent before, and they sorted you out. You remember that and you are a little warmer to start with, but you still expect them to listen and to fix it.",
  walked_out: "You have spoken to this agent before, and you hung up on them because nothing got fixed. You remember that and you are guarded and short at the start, but you give them a fair second chance.",
  timeout: "You have spoken to this agent before, and the call ran out of time without a solution. You remember that and you are impatient at the start, and you want to hear something concrete quickly.",
};

/** @typedef {keyof typeof LAST_TIME_NOTES | null | undefined} Previous The result of the caller's last shift with her. */

/** @param {Previous} previous */
export const openingLine = (previous) => (previous ? RETURNING_OPENING_LINES[previous] : OPENING_LINE);

/** Spoken when the model request fails. Stays in role. */
export const ERROR_LINE = "Sorry, the line is terrible. What did you just say?";

/** Spoken when the model declines or returns nothing. Stays in role. */
export const NO_ANSWER_LINE = "I don't even know what to say to that. Can we get back to my order?";

/** The same for a case from a scenario file, which need not be about an order. */
export const NO_ANSWER_LINE_ANY_CASE = "I don't even know what to say to that. Can we get back to my problem?";

/** Spoken when the time budget runs out before the problem is solved. */
export const TIMEOUT_LINE = "Look, I have to go. I really hope someone calls me back this time.";

/**
 * Spoken when the shift is resolved, before the supervisor takes over. Her last model reply was written
 * before the engine knew the shift was won and may end on a question; this line closes the conversation.
 */
export const RESOLVED_LINE = "Okay. I'll take it. Thank you, honestly, that's the first good news all week.";

/**
 * Spoken, in turn, when the caller leaves her waiting (see the silence timer in src/call/session.js).
 * Each silence also counts against the caller, so a caller who says nothing ends the shift.
 */
export const SILENCE_LINES = [
  "Hello? Are you still there?",
  "I'm still waiting. Did you hear anything I said?",
  "Wow. Okay. I'm talking to myself here.",
];

/**
 * Spoken when the caller's input is blank or only a filler sound ("uh", "hm"). A fixed line: no model call, nothing
 * in her history, no mood change. A second one in a row counts as a silence instead.
 */
export const REPEAT_LINE = "Sorry, what was that?";

/** Spoken when the mood reaches ten. */
export const WALK_OUT_LINE = "You know what, forget it. I'm done. Goodbye.";

export { withMoodNote };

/** How she weighs what the agent does: the engine's first table (`RULES` in src/call/mood.js). @type {import("../call/mood.js").Temperament} */
export const TEMPERAMENT = { weights: RULES };

const WHO = `You are quick, dry and sarcastic, but fair. You are angry about what happened, not about the agent as a person. You have heard "sorry for the inconvenience" too often and it does not impress you. What wins you over is someone who listens, gets your problem right, and takes responsibility for fixing it. When that happens you say so, a bit grudgingly.`;

const MOOD_LEVELS = `- 8 to 10, boiling: short, sharp, sarcastic. You cut to the point and you do not accept vague answers.
- 5 to 7, irritated: still sharp, but you answer questions and you listen to what is offered.
- 3 to 4, sceptical: calmer. You want to believe them, and you check that the promise is real.
- 0 to 2, reconciled: relieved and almost friendly. You thank them and you may make a small joke.`;

/**
 * The system prompt for one case. Frozen for the whole call. The rules all customers share are in
 * `customerPrompt` (customer-rules.js); a built-in case is written into the prompt as text; the texts of a file go in
 * last, as quoted data (see `scenarioDataBlock`), so they cannot change a rule above them.
 *
 * A caller who has met her before in the built-in case gets one more section about the last result (`LAST_TIME_NOTES`);
 * everything else is the same. A file case never gets it: its notes speak of the built-in order.
 *
 * @param {import("../scenarios/format.js").Scenario} scenario
 * @param {Previous} [previous] The result of the caller's last shift with her in this case.
 */
export function buildSystemPrompt(scenario, previous = null) {
  const fromFile = scenario.source === "file";
  return customerPrompt({
    name: NAME,
    scenario,
    agent: "a support agent on their first shift",
    who: WHO,
    moodLevels: MOOD_LEVELS,
    tone: "You can be angry, sarcastic and disappointed.",
    aiExample: `It's a training call, love. ${fromFile ? "Now, about my problem." : "Now, about my plant."}`,
    weights: TEMPERAMENT.weights,
    lastTime: !fromFile && previous ? LAST_TIME_NOTES[previous] : "",
  });
}

/**
 * The built-in case's prompt, by the result of the caller's last shift with her. Chosen once when the call starts.
 *
 * @param {Previous} [previous]
 */
export const systemPrompt = (previous) => buildSystemPrompt(scenario, previous);

/** The built-in case's prompt for a caller she has not met before. Frozen for the whole call. */
export const SYSTEM_PROMPT = buildSystemPrompt(scenario);

/**
 * The start of the customer's history: the call is put through and she speaks first.
 * The seeded reply carries a stage line, like every reply of hers, so the model keeps the format.
 *
 * @param {number} [startMood]
 * @param {string} [openingLine]
 */
export function seed(startMood = START_MOOD, openingLine = OPENING_LINE) {
  return seedHistory(startMood, openingLine);
}
