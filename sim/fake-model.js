// @ts-check

const CANNED_REPLIES = [
  ["Sure, ", "I can help ", "with that. ", "What is your order number?"],
  ["Thanks. ", "Let me look ", "that up for you. ", "One moment."],
  ["I found it. ", "Your order ", "ships tomorrow."],
];

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A stand-in for the Anthropic client that needs no API key: every request is
 * answered with the next canned reply (then they repeat), streamed in a few
 * deltas with short pauses so that the timings look like a model's.
 * Ignores what it is asked, so it is for trying the simulator, not the agent.
 *
 * @param {{ firstDeltaMs?: number, deltaMs?: number }} [options]
 */
export function scriptedModel({ firstDeltaMs = 60, deltaMs = 25 } = {}) {
  let next = 0;
  return {
    messages: {
      stream() {
        const deltas = /** @type {string[]} */ (CANNED_REPLIES[next++ % CANNED_REPLIES.length]);
        /** @type {((delta: string) => void)[]} */
        const listeners = [];
        /** @type {() => void} */
        let abort = () => {};
        const aborted = new Promise((_, reject) => {
          abort = () => reject(new Error("Request was aborted."));
        });
        aborted.catch(() => {});

        const finished = (async () => {
          await sleep(firstDeltaMs);
          for (const [index, delta] of deltas.entries()) {
            if (index > 0) await sleep(deltaMs);
            for (const listener of listeners) listener(delta);
          }
          return { content: [{ type: "text", text: deltas.join("") }], stop_reason: "end_turn" };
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
      },
    },
  };
}
