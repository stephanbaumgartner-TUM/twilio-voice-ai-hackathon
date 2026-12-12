// @ts-check
import { buildApp } from "../src/app.js";
import { applyTurn, initialMood, outcome as outcomeOf } from "../src/call/mood.js";
import { parseStageLine } from "../src/call/stage-line.js";
import { STAGE_LINE_PATTERN } from "../src/call/signals.js";
import { CUSTOMERS } from "../src/characters/index.js";
import * as supervisor from "../src/characters/supervisor.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { replayModel } from "./replay-model.js";
import { REWIND_SETTLE_MS, rewindOf, rewindSettings, waitForOffer } from "./rewind-step.js";

/** @typedef {import("./replay-model.js").Fixture} Fixture */
/** @typedef {import("./checks.js").Utterance} Utterance */

/**
 * The customer character a fixture plays against: its `customer` field, default customer one.
 *
 * @param {Fixture} fixture
 */
export function customerOf(fixture) {
  const name = fixture.customer ?? "dana";
  const character = Object.hasOwn(CUSTOMERS, name) ? CUSTOMERS[/** @type {keyof typeof CUSTOMERS} */ (name)] : undefined;
  if (!character) throw new Error(`Unknown customer ${name}. Known: ${Object.keys(CUSTOMERS).join(", ")}`);
  return character;
}

/** At most this many caller turns are played. */
export const MAX_PLAYED_TURNS = 10;

/** The supervisor speaks in her own language code; everything else is the customer. */
const SUPERVISOR_LANGUAGE = supervisor.VOICE.language;
/** How long to wait after a reply for a whisper tip, which the server sends as a message of its own right after it. */
const TIP_WAIT_MS = 50;

/**
 * @typedef {object} CallResult
 * @property {string} outcome `resolved`, `walked_out`, `timeout`, or `none` when the call did not reach an outcome.
 * @property {number[]} moodCurve Start mood and the mood after each customer turn.
 * @property {number} turnsPlayed
 * @property {number} fixtureTurns
 * @property {Utterance[]} utterances Everything spoken aloud, in order.
 * @property {{ requests: number, customer: number, supervisor: number }} requests Model requests made by the server.
 * @property {string[]} fixtureErrors Problems with the fixture or the run itself.
 * @property {{ round: number, firstChange: number, secondChange: number | null, verdict: string } | null} rewind What the server's shift report holds
 *   about the replay of the worst moment (numbers and a verdict name), or null when none took place.
 */

/**
 * Plays one fixture through the real server pipeline in this process: relay, session, stage-line filter,
 * mood engine, outcome and debrief. Only the model is replaced.
 *
 * Mood and outcome are recomputed here from the stage lines of the replies the server was given, with the same
 * mood rules and the same server signal (`interrupted` counts for the turn after an interruption) as the session.
 * The session does not expose its mood state, and its logs are content-free by design.
 *
 * @param {Fixture} fixture
 * @param {object} [options]
 * @param {number} [options.endTimeoutMs] How long to wait for the server to end the call.
 * @returns {Promise<CallResult>}
 */
export async function playFixture(fixture, { endTimeoutMs = 5000 } = {}) {
  const replay = replayModel(fixture);
  const character = customerOf(fixture);
  // The fixture's customer plays her or his own built-in case, as if the level had chosen it.
  const scenarios = { byName: new Map([[character.SCENARIO.id, character.SCENARIO]]), forced: character.SCENARIO };
  const app = buildApp({ client: replay.client, session: { rewind: rewindSettings(Boolean(fixture.rewind)), closingDelayMs: () => 10 }, scenarios });
  /** @type {string | null} */
  let shiftCode = null;
  app.shiftReports.subscribe((event) => {
    if (event.type === "start") shiftCode = event.code;
  });
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const call = new SimulatedCall({ baseUrl });
  /** @type {Utterance[]} */
  const utterances = [];
  /** @type {string[]} */
  const fixtureErrors = [];
  /** @param {{ text: string, lang: string | undefined }} spoken */
  const record = ({ text, lang }) =>
    utterances.push({ speaker: lang === SUPERVISOR_LANGUAGE ? "supervisor" : "customer", text });

  let mood = initialMood(character.START_MOOD);
  /** @type {string | null} */
  let outcome = null;
  let turnsPlayed = 0;
  let previousInterrupted = false;
  let emptyTurns = 0;

  try {
    const setup = await call.setup();
    if (!setup.relay) throw new Error("The server did not connect the call to ConversationRelay.");
    if (setup.welcomeGreeting) utterances.push({ speaker: "supervisor", text: setup.welcomeGreeting });
    record(await call.nextUnprompted({ timeoutMs: endTimeoutMs }));
    // Entries of `call.unprompted` already recorded: the opening is the first.
    let recorded = 1;

    for (const turn of fixture.turns.slice(0, MAX_PLAYED_TURNS)) {
      const { interruptAfterChars } = turn;
      let interrupted = false;
      const reply = await call
        .say(turn.caller, {
          timeoutMs: endTimeoutMs,
          onToken: (_token, textSoFar) => {
            if (interruptAfterChars && !interrupted && textSoFar.length >= interruptAfterChars) {
              interrupted = true;
              call.interrupt(textSoFar.slice(0, interruptAfterChars));
            }
          },
        })
        .catch((error) => {
          if (call.ended?.by === "server") return null;
          throw error;
        });
      turnsPlayed++;
      if (reply) record(reply);
      // A whisper tip follows the reply as a message of its own: record it in its place, before the next caller turn.
      await new Promise((resolve) => setTimeout(resolve, TIP_WAIT_MS));
      for (const spoken of call.unprompted.slice(recorded)) record(spoken);
      recorded = call.unprompted.length;

      const replyText = replay.customerReplies[turnsPlayed - 1] ?? "";
      const stageLine = /^\s*(\[signals:[^\]\n]*\])/.exec(replyText)?.[1] ?? "";
      // The same rule as the session: a turn with a valid stage line in which nothing counted, and no server signal, is
      // an empty turn; from the second in a row it is `no_progress`. A missing stage line neither counts nor breaks the run.
      const reported = parseStageLine(stageLine);
      const wellFormed = STAGE_LINE_PATTERN.test(stageLine);
      const options = { temperament: character.TEMPERAMENT };
      const nothingCounted = applyTurn(mood, reported, options).rounds.at(-1)?.signals.length === 0 && !previousInterrupted;
      if (!nothingCounted) emptyTurns = 0;
      else if (wellFormed) emptyTurns++;
      const signals =
        nothingCounted && wellFormed && emptyTurns >= 2 ? ["no_progress"] : [...reported, ...(previousInterrupted ? ["interrupted"] : [])];
      mood = applyTurn(mood, signals, options);
      previousInterrupted = interrupted;
      outcome = outcomeOf(mood);
      if (!reply || outcome || call.ended) break;
    }

    if (outcome && fixture.rewind) {
      // After the debrief the supervisor offers the rewind: the caller says yes, the customer says the worst line again, the caller
      // answers (after the server's grace time for the tail of a yes), and the customer's reply is compared with the first try.
      if (await waitForOffer(call, endTimeoutMs)) {
        for (const spoken of call.unprompted.slice(recorded)) record(spoken);
        recorded = call.unprompted.length;
        record(await call.say("Yes.", { timeoutMs: endTimeoutMs }));
        await new Promise((resolve) => setTimeout(resolve, REWIND_SETTLE_MS));
        record(await call.say(fixture.rewind.caller, { timeoutMs: endTimeoutMs }));
      } else fixtureErrors.push("The fixture has a rewind but the supervisor made no offer.");
    }

    if (outcome) {
      // The walk-out line and the supervisor's closing follow the last reply, then the server sends `end`.
      /** @type {NodeJS.Timeout | undefined} */
      let timer;
      const ended = await Promise.race([
        call.closed.then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(resolve, endTimeoutMs, false);
        }),
      ]);
      clearTimeout(timer);
      if (!ended) fixtureErrors.push("The server did not end the call after the debrief.");
      for (const spoken of call.unprompted.slice(recorded)) record(spoken);
      if (!utterances.some((u) => u.speaker === "supervisor" && u.text !== setup.welcomeGreeting)) {
        fixtureErrors.push("The call reached an outcome but the supervisor said no closing.");
      }
    }
  } finally {
    await call.hangup().catch(() => {});
    await app.close();
  }

  if (call.protocolErrors.length > 0) fixtureErrors.push(`Messages Twilio would reject: ${[...new Set(call.protocolErrors)].join("; ")}`);
  fixtureErrors.push(...replay.errors);
  const unused = fixture.turns.length - turnsPlayed;
  if (unused > 0) fixtureErrors.push(`${unused} fixture turn(s) were never played.`);
  if (!outcome) fixtureErrors.push("The call reached no outcome: no resolution, walk-out or timeout.");
  if (fixture.debrief !== undefined && replay.counts.supervisor === 0) {
    fixtureErrors.push("The fixture has a debrief but the call never reached one.");
  }

  const rewind = rewindOf(app.shiftReports, shiftCode);
  if (fixture.rewind && !rewind) fixtureErrors.push("The fixture has a rewind but the server replayed nothing.");
  return {
    outcome: outcome ?? "none",
    moodCurve: mood.curve,
    turnsPlayed,
    fixtureTurns: fixture.turns.length,
    utterances,
    requests: { ...replay.counts },
    fixtureErrors,
    rewind,
  };
}
