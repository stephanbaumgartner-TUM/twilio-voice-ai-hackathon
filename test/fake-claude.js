// @ts-check

/**
 * One scripted model response.
 *
 * @typedef {object} Step
 * @property {string[]} [deltas] Text deltas, streamed one per tick.
 * @property {{ id: string, name: string, input: unknown }[]} [toolUses]
 * @property {string} [stopReason] Defaults to "tool_use" with tool calls, otherwise "end_turn".
 * @property {Promise<void>} [gate] The response stays unfinished until this resolves.
 * @property {Error} [error] The request fails with this instead of finishing.
 */

const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Stand-in for the Anthropic client: each `messages.stream()` call plays the
 * next step of the script and records the request it was given.
 *
 * @param {Step[]} script
 */
export function fakeClaude(script) {
  /** @type {any[]} */
  const requests = [];
  const client = {
    messages: {
      /** @param {unknown} params */
      stream(params) {
        requests.push(structuredClone(params));
        const step = script.shift();
        if (!step) throw new Error("The script has no response left for this request");
        return fakeStream(step);
      },
    },
  };
  return { client: /** @type {any} */ (client), requests };
}

/** @param {Step} step */
function fakeStream({ deltas = [], toolUses = [], stopReason, gate, error }) {
  /** @type {((delta: string) => void)[]} */
  const listeners = [];
  /** @type {() => void} */
  let abort = () => {};
  const aborted = new Promise((_, reject) => {
    abort = () => reject(new Error("Request was aborted."));
  });
  aborted.catch(() => {});

  const finished = (async () => {
    await tick();
    for (const delta of deltas) {
      for (const listener of listeners) listener(delta);
      await tick();
    }
    await gate;
    if (error) throw error;
    const text = deltas.join("");
    return {
      content: [
        ...(text ? [{ type: "text", text }] : []),
        ...toolUses.map((toolUse) => ({ type: "tool_use", ...toolUse })),
      ],
      stop_reason: stopReason ?? (toolUses.length > 0 ? "tool_use" : "end_turn"),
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

/**
 * Resolves once `condition` holds, checking after every tick.
 *
 * @param {() => boolean} condition
 */
export async function until(condition) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (condition()) return;
    await tick();
  }
  throw new Error("Condition was not met in time");
}
