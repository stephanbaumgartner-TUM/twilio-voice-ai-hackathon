// @ts-check

const CANNED_REPLIES = [
  ["Sure, ", "I can help ", "with that. ", "What is your order number?"],
  ["Thanks. ", "Let me look ", "that up for you. ", "One moment."],
  ["I found it. ", "Your order ", "ships tomorrow."],
];

/**
 * Words in the caller's text that make the stand-in report a signal, so that a simulated shift has a mood that moves (and a worst
 * moment to replay). Opt-in (`fakeSignals`, set by `"fakeSignals": true` in a sim script): without it every reply is plain, with no stage line.
 *
 * @type {[RegExp, string][]}
 */
const CUES = [
  [/calm down/i, "told_to_calm_down"],
  [/sorry/i, "apology"],
  [/frustrating/i, "empathy"],
  [/nine days/i, "restated_problem"],
  [/own it|take care of/i, "ownership"],
  [/replacement|refund/i, "concrete_step"],
];

/** What the stand-in supervisor says about a shift. */
const DEBRIEF = "That was a tough shift. Next time, say sorry early and say the problem back.";

/** The last message of a request as text, without the mood note of a customer turn. @param {any} params */
function lastText(params) {
  const content = params?.messages?.at(-1)?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => block?.text ?? "").join("") : "";
  return text.replace(/^\[mood: \d+\]\n/, "");
}

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A stand-in for the Anthropic client that needs no API key: every request is
 * answered with the next canned reply (then they repeat), streamed in a few
 * deltas with short pauses so that the timings look like a model's.
 * With `fakeSignals` it looks at the caller's text for a few cue words (see `CUES`) and for the supervisor's debrief request; without
 * it, it ignores what it is asked. Either way it is for trying the simulator, not the agent.
 *
 * @param {{ firstDeltaMs?: number, deltaMs?: number, fakeSignals?: boolean }} [options]
 */
export function scriptedModel({ firstDeltaMs = 60, deltaMs = 25, fakeSignals = false } = {}) {
  let next = 0;
  return {
    messages: {
      /** @param {unknown} [params] */
      stream(params) {
        const text = fakeSignals ? lastText(params) : "";
        const signals = CUES.filter(([cue]) => cue.test(text)).map(([, name]) => name);
        const deltas = text.startsWith("[shift over]")
          ? [DEBRIEF]
          : signals.length > 0
            ? [`[signals: ${signals.join(", ")}]\n`, ...(/** @type {string[]} */ (CANNED_REPLIES[next++ % CANNED_REPLIES.length]))]
            : /** @type {string[]} */ (CANNED_REPLIES[next++ % CANNED_REPLIES.length]);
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
