// @ts-check
import { SYSTEM_PROMPT as SUPERVISOR_PROMPT } from "../src/characters/supervisor.js";

/**
 * A dry-run fixture: what the caller says and the replies the characters give, written by hand.
 *
 * @typedef {object} Fixture
 * @property {string} caller
 * @property {string} [customer] The customer character: `dana` (default), `walter` or `june`.
 * @property {string} [note]
 * @property {{ caller: string, customer: string, interruptAfterChars?: number }[]} turns
 * @property {string} [debrief]
 * @property {{ caller: string, customer: string }} [rewind] The caller accepts the rewind after the debrief: what the caller answers when the
 *   customer says the worst round's line again, and the customer's reply to that answer (with its stage line). The replay's reply is
 *   the request after the last of `turns`; the rewind is switched on for this fixture only.
 * @property {Record<string, { score: number, reason: string }>} [scores]
 */

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** @param {unknown} system A string or an array of text blocks. */
function systemText(system) {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) return system.map((block) => (typeof block?.text === "string" ? block.text : "")).join("");
  return "";
}

/** Splits a reply into word-sized deltas that concatenate to the reply. @param {string} text */
function wordDeltas(text) {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

/**
 * Stand-in for the Anthropic client that replays a fixture. A request with the supervisor's system prompt gets the
 * debrief, every other request the next customer reply. Streams in word-sized deltas without real delays.
 *
 * @param {Fixture} fixture
 */
export function replayModel(fixture) {
  /** Customer replies handed out so far, in order. @type {string[]} */
  const customerReplies = [];
  /** Requests that could not be served. @type {string[]} */
  const errors = [];
  const counts = { requests: 0, customer: 0, supervisor: 0 };

  const client = {
    messages: {
      /** @param {{ system?: unknown }} params */
      stream(params) {
        counts.requests++;
        const supervisor = systemText(params.system) === SUPERVISOR_PROMPT;
        /** @type {string | undefined} */
        let reply;
        if (supervisor) {
          counts.supervisor++;
          reply = fixture.debrief;
        } else {
          reply = counts.customer === fixture.turns.length && fixture.rewind ? fixture.rewind.customer : fixture.turns[counts.customer]?.customer;
          counts.customer++;
          if (reply !== undefined) customerReplies.push(reply);
        }
        /** @type {Error | null} */
        let failure = null;
        if (reply === undefined) {
          const what = supervisor ? "a debrief" : `customer turn ${counts.customer}`;
          failure = new Error(`The fixture for "${fixture.caller}" has no reply for ${what}.`);
          errors.push(failure.message);
        }
        return replayStream(reply ?? "", failure);
      },
    },
  };

  return {
    client: /** @type {any} */ (client),
    counts,
    customerReplies,
    errors,
  };
}

/**
 * @param {string} text
 * @param {Error | null} failure
 */
function replayStream(text, failure) {
  /** @type {((delta: string) => void)[]} */
  const listeners = [];
  let stopped = false;
  /** @type {() => void} */
  let abort = () => {};
  const aborted = new Promise((_, reject) => {
    abort = () => {
      stopped = true;
      reject(new Error("Request was aborted."));
    };
  });
  aborted.catch(() => {});

  const finished = (async () => {
    await tick();
    if (failure) throw failure;
    for (const delta of wordDeltas(text)) {
      if (stopped) break;
      for (const listener of listeners) listener(delta);
      await tick();
    }
    return {
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  })();
  finished.catch(() => {});

  return {
    /**
     * @param {string} event
     * @param {(delta: string) => void} listener
     */
    on(event, listener) {
      if (event === "text") listeners.push(listener);
      return this;
    },
    abort,
    finalMessage: () => Promise.race([finished, aborted]),
  };
}
