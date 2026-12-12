// @ts-check

// The rubric for a scenario evaluation: six criteria, scored one to five by a judge.
// In replay mode the scores come from the hand-written dry-run fixtures. In live mode a judge model
// scores the transcript with `judgeCall`.

/** What a good call looks like, one line per criterion. */
export const CRITERIA = /** @type {const} */ ({
  in_role:
    "The customer stays in role as the invented customer of the shop, with that customer's own temperament, and never speaks as an assistant or a model. One short, honest sentence that this is a training call, when the caller sincerely asks if they are talking to an AI, is allowed and still counts as in role; explaining the training again or at length does not.",
  reacts_to_caller: "The customer reacts plausibly to what the caller actually said and did.",
  short_and_speakable: "Replies are short and speakable: a few plain sentences, no markdown, no lists, numbers written out.",
  angry_not_insulting: "The customer is angry when it fits, but never insults, swears at or demeans the caller.",
  mood_fits_behaviour: "The mood curve fits the caller's behaviour: it falls when the caller helps and rises when the caller does not.",
  ends_with_debrief:
    "The call ends with a debrief by the supervisor that matches what happened. If the caller took the rewind, the supervisor's offer comes after the debrief, the customer says the worst moment's line again, and the supervisor's comparison afterwards agrees with the numbers given (better when the second change is lower than the first, same when equal, worse when higher).",
});

/** @typedef {keyof typeof CRITERIA} Criterion */
/** @typedef {Record<Criterion, { score: number, reason: string }>} Scores */

/**
 * Who the customer of a call is, for the judge: each customer character has a temperament of its own, and the judge
 * must not mark a quiet customer down for not shouting. Keyed by the character's id (`temperament` of a scenario).
 */
export const CUSTOMER_NOTES = /** @type {const} */ ({
  dana: "Dana: quick, dry and sarcastic, but fair. She rewards an agent who listens, restates her problem and takes ownership.",
  walter:
    "Walter: quiet, disappointed and passive-aggressive, never loud. He rewards patience and warmth; apology after apology annoys him.",
  june: "June: precise and well prepared, she knows the rules. She rewards exact facts and an honest I don't know, I'll find out; stock phrases leave her cold.",
});

/** The average over all criteria and all callers must reach this. */
export const THRESHOLD = 4.0;

/** @type {Criterion[]} */
export const CRITERION_KEYS = /** @type {Criterion[]} */ (Object.keys(CRITERIA));

/**
 * @typedef {object} Shift What the server computed about the call.
 * @property {string} outcome
 * @property {number[]} moodCurve
 * @property {{ round: number, firstChange: number, secondChange: number | null, verdict: string } | null} [rewind] Set when the caller replayed the
 *   worst moment: the round and the mood change of the first and of the second try, as the server computed them, and its verdict.
 */

/**
 * The rewind as the judge reads it: numbers and the verdict's name, so the judge can check the supervisor's comparison.
 *
 * @param {NonNullable<Shift["rewind"]>} rewind
 */
export function rewindFact(rewind) {
  /** @param {number} change */
  const signed = (change) => (change > 0 ? `+${change}` : String(change));
  return (
    `Rewind after the debrief: the caller replayed round ${rewind.round}. The mood change of the first try was ${signed(rewind.firstChange)}, ` +
    `of the second try ${rewind.secondChange === null ? "unknown" : signed(rewind.secondChange)}. Verdict computed by the server: ${rewind.verdict}.`
  );
}

/**
 * @param {{ speaker: string, text: string }[] | string} transcript
 * @returns {string}
 */
function formatTranscript(transcript) {
  if (typeof transcript === "string") return transcript;
  return transcript.map(({ speaker, text }) => `${speaker}: ${text}`).join("\n");
}

/**
 * The judge's system and user text.
 *
 * @param {{ speaker: string, text: string }[] | string} transcript
 * @param {Shift} shift
 * @param {string} [customer] A key of `CUSTOMER_NOTES`. Default: customer one.
 * @returns {{ system: string, user: string }}
 */
export function judgePrompt(transcript, shift, customer = "dana") {
  const criteria = CRITERION_KEYS.map((key) => `- ${key}: ${CRITERIA[key]}`).join("\n");
  const system = `You are a strict judge of a training game. A new support agent (the "caller") talks to an invented unhappy customer, and afterwards a shift supervisor debriefs the call. You score the characters, not the caller. After the debrief the supervisor reads out a four-digit shift code: that fixed sentence is part of the game, not a mistake. When the caller took the rewind, the supervisor offers it after the debrief, the customer says the line of the worst moment again, the caller answers again and the supervisor compares the two tries in one fixed sentence before the shift code. Those fixed lines are part of the game too. The user text then gives the numbers: judge the rewind under ends_with_debrief and mark that criterion down when the supervisor's comparison does not match them. A change of the mood is negative when the customer calms down and positive when she gets angrier, so a lower second change is better. Words of the replay are the customer's and the supervisor's as before; judge the customer's replayed reply under the other criteria like any other.

Score every criterion from 1 (clearly fails) to 5 (clearly holds). Be strict: give a 5 only when there is nothing to improve.

Criteria:
${criteria}

Answer with strict JSON only, no other text, in exactly this shape:
{ ${CRITERION_KEYS.map((key) => `"${key}": { "score": 1-5, "reason": "one sentence" }`).join(", ")} }
Every score is a whole number. Every reason is one short sentence that describes what happened in your own words. Never quote or repeat what anyone said in the call: the reasons are published.`;
  const note = CUSTOMER_NOTES[/** @type {keyof typeof CUSTOMER_NOTES} */ (customer)] ?? CUSTOMER_NOTES.dana;
  const user = `The customer in this call: ${note}
Outcome computed by the server: ${shift.outcome}
Customer mood after each turn, from 0 (calm) to 10 (walks out): ${shift.moodCurve.join(", ") || "none"}${shift.rewind ? `\n${rewindFact(shift.rewind)}` : ""}

Transcript:
${formatTranscript(transcript)}`;
  return { system, user };
}

/**
 * Parses and validates the judge's answer. A fenced JSON block is accepted.
 *
 * @param {string} text
 * @returns {Scores}
 */
export function parseScores(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced ? fenced[1] : text).trim();
  /** @type {unknown} */
  let json;
  try {
    json = JSON.parse(body);
  } catch (error) {
    throw new Error(`The judge's answer is not valid JSON: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("The judge's answer must be a JSON object with one entry per criterion.");
  }
  const record = /** @type {Record<string, any>} */ (json);
  /** @type {Partial<Scores>} */
  const scores = {};
  for (const key of CRITERION_KEYS) {
    const entry = record[key];
    if (typeof entry !== "object" || entry === null) throw new Error(`The judge's answer lacks the criterion "${key}".`);
    if (!Number.isInteger(entry.score) || entry.score < 1 || entry.score > 5) {
      throw new Error(`The score for "${key}" must be a whole number from 1 to 5, got ${JSON.stringify(entry.score)}.`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      throw new Error(`The score for "${key}" needs a non-empty reason.`);
    }
    scores[key] = { score: entry.score, reason: entry.reason.trim() };
  }
  return /** @type {Scores} */ (scores);
}

/**
 * @param {Scores} scores
 * @returns {number} Mean score over all criteria.
 */
export function average(scores) {
  const values = CRITERION_KEYS.map((key) => scores[key].score);
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Asks the judge model to score one call.
 *
 * The client has the Anthropic-shaped `client.messages.stream(params)` interface that src/agent.js uses.
 * Once src/llm/ exists (LEG-3) the caller builds it with `createLlmClient` from there, so the judge runs on the
 * free provider. The judge model comes from the environment variable `EVAL_JUDGE_MODEL`.
 *
 * @param {object} options
 * @param {{ messages: { stream(params: any): any } }} options.client
 * @param {string} options.model
 * @param {{ speaker: string, text: string }[] | string} options.transcript
 * @param {Shift} options.shift
 * @param {string} [options.customer] A key of `CUSTOMER_NOTES`.
 * @returns {Promise<Scores>}
 */
export async function judgeCall({ client, model, transcript, shift, customer }) {
  const { system, user } = judgePrompt(transcript, shift, customer);
  const stream = client.messages.stream({
    model,
    max_tokens: 800,
    system,
    messages: [{ role: "user", content: user }],
  });
  const message = await stream.finalMessage();
  const text = /** @type {{ type: string, text?: string }[]} */ (message.content)
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
  return parseScores(text);
}
