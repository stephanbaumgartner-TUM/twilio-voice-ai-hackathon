// @ts-check

/**
 * A script is a JSON array of steps, played in order. Or an object `{ "fakeSignals": true, "steps": [...] }`: with `fakeSignals` the
 * stand-in model (`--fake`) reports a signal for a few cue words, so the mood moves (used by `rewind.json`). Default: off. Every step is an object
 * of one of these shapes:
 *
 *   { "say": "I want a refund", "interruptAfterChars": 20 }   The caller says it and waits for the reply.
 *                                                              With interruptAfterChars the caller talks over the
 *                                                              reply as soon as it is that many characters long.
 *   { "dtmf": "5" }                                           A key press: 0-9, * or #. Reaches the server only
 *                                                              when the TwiML turns on dtmfDetection.
 *   { "silence": 3 }                                          The caller stays quiet for that many seconds (0-600).
 *   { "hangup": true }                                        The caller hangs up. Implied after the last step.
 *
 * @typedef {{ say: string, interruptAfterChars?: number }
 *   | { dtmf: string }
 *   | { silence: number }
 *   | { hangup: true }} Step
 */

const SHAPES = `Steps look like {"say": "text"}, {"say": "text", "interruptAfterChars": 20}, {"dtmf": "5"}, {"silence": 3} or {"hangup": true}.`;

/** @param {unknown} script @returns {script is { steps?: unknown, fakeSignals?: unknown }} */
function isObjectScript(script) {
  return script !== null && typeof script === "object" && !Array.isArray(script) && ("steps" in script || "fakeSignals" in script);
}

/** Whether the script asks the stand-in model for cue-word signals. @param {unknown} script */
export function wantsFakeSignals(script) {
  return isObjectScript(script) && script.fakeSignals === true;
}

/**
 * Checks a parsed script. Throws an Error that says which step is wrong and how.
 *
 * @param {unknown} script
 * @returns {Step[]}
 */
export function validateScript(script) {
  if (isObjectScript(script)) {
    const unknown = Object.keys(script).filter((key) => key !== "steps" && key !== "fakeSignals");
    if (unknown.length > 0) throw new Error(`Unknown field ${unknown.map((key) => `"${key}"`).join(", ")} in the script. ${SHAPES}`);
    if (script.fakeSignals !== undefined && typeof script.fakeSignals !== "boolean") throw new Error(`"fakeSignals" must be true or false. ${SHAPES}`);
    return validateScript(script.steps);
  }
  if (!Array.isArray(script)) throw new Error(`A script must be a JSON array of steps. ${SHAPES}`);
  if (script.length === 0) throw new Error(`The script has no steps. ${SHAPES}`);
  script.forEach((step, index) => {
    /** @param {string} problem @returns {never} */
    const fail = (problem) => {
      throw new Error(`Step ${index + 1}: ${problem}. ${SHAPES}`);
    };
    if (step === null || typeof step !== "object" || Array.isArray(step)) fail("must be an object");
    const keys = Object.keys(step);
    const kind = ["say", "dtmf", "silence", "hangup"].filter((name) => keys.includes(name));
    if (kind.length !== 1) fail(`needs exactly one of "say", "dtmf", "silence" or "hangup", found ${kind.length}`);
    const allowed = kind[0] === "say" ? ["say", "interruptAfterChars"] : kind;
    const unknown = keys.filter((key) => !allowed.includes(key));
    if (unknown.length > 0) fail(`unknown field ${unknown.map((key) => `"${key}"`).join(", ")} for "${kind[0]}"`);

    if (step.say !== undefined && (typeof step.say !== "string" || step.say.trim() === "")) {
      fail(`"say" must be a non-empty string`);
    }
    if (
      step.interruptAfterChars !== undefined &&
      !(Number.isInteger(step.interruptAfterChars) && step.interruptAfterChars > 0)
    ) {
      fail(`"interruptAfterChars" must be a positive whole number`);
    }
    if (step.dtmf !== undefined && !(typeof step.dtmf === "string" && /^[0-9*#]$/.test(step.dtmf))) {
      fail(`"dtmf" must be a single key: 0-9, * or #`);
    }
    if (
      step.silence !== undefined &&
      !(typeof step.silence === "number" && step.silence >= 0 && step.silence <= 600)
    ) {
      fail(`"silence" must be a number of seconds between 0 and 600`);
    }
    if (step.hangup !== undefined && step.hangup !== true) fail(`"hangup" must be true`);
  });
  return /** @type {Step[]} */ (script);
}
