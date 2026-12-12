// @ts-check
import { REWIND_OFFER_BROWSER_LINE, REWIND_OFFER_PHONE_LINE } from "../src/characters/supervisor.js";

// The caller's part of the rewind in both evaluation harnesses: wait for the supervisor's offer, accept it, and let the
// server's own tail guard pass (it drops any prompt within the first 1.5 seconds of the replay) before the caller answers.

// Timing note: the yes is sent right after the offer line was spoken. That relies on the harness's near-zero `closingDelayMs`, which
// makes the session treat the offer as played at once; with the real estimate of the speech length the yes would arrive too early.

/** A little more than `REPLAY_GRACE_MS` of the session (1.5 seconds). */
export const REWIND_SETTLE_MS = 1700;

/** The rewind settings of a harness: only the caller that takes the rewind has it on, so the other results stay comparable. @param {boolean} enabled */
export const rewindSettings = (enabled) => ({ enabled, offerMs: 7000, replayMs: 40_000 });

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until the supervisor has spoken the offer line (it comes instead of the shift code, after the debrief).
 *
 * @param {import("../sim/simulated-call.js").SimulatedCall} call
 * @param {number} timeoutMs
 * @returns {Promise<boolean>} False: the call ended or the time ran out without an offer.
 */
export async function waitForOffer(call, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const isOffer = (/** @type {{ text: string }} */ spoken) => spoken.text === REWIND_OFFER_PHONE_LINE || spoken.text === REWIND_OFFER_BROWSER_LINE;
  while (!call.unprompted.some(isOffer)) {
    if (call.ended || Date.now() > deadline) return false;
    await sleep(20);
  }
  return true;
}

/**
 * What a shift report remembers of the rewind, as the judge and the report line need it.
 *
 * @param {import("../src/shift/reports.js").ShiftReports} reports
 * @param {string | null} code
 * @returns {{ round: number, firstChange: number, secondChange: number | null, verdict: string } | null}
 */
export function rewindOf(reports, code) {
  return (code && reports.get(code)?.rewind) || null;
}
