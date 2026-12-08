// @ts-check

// Wraps a model client for the scenario evaluation: requests are spaced to stay under the free tier's
// requests-per-minute limit, and a request that is refused for rate limit or overload before its first token is
// tried again instead of failing. On a phone call waiting is worse than the fallback line; in an evaluation the
// fallback line would only measure the rate limit, not the characters.

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {unknown} error */
const retryable = (error) => {
  const status = /** @type {{ status?: unknown }} */ (error)?.status;
  return status === 429 || (typeof status === "number" && status >= 500);
};

/**
 * @param {import("../src/llm/types.js").ModelClient} inner
 * @param {object} options
 * @param {number} options.minIntervalMs At least this long between the starts of two requests.
 * @param {number} options.retryBudgetMs How long one request may keep retrying.
 * @param {(sample: { firstTokenMs: number | null }) => void} [options.onTiming] Per request that succeeded, from the
 *   moment it was sent (after spacing and retry waits) to the first text.
 */
export function rateLimited(inner, { minIntervalMs, retryBudgetMs, onTiming }) {
  let nextStartAt = 0;
  const requests = { count: 0, retries: 0 };

  async function slot() {
    const now = Date.now();
    const at = Math.max(now, nextStartAt);
    nextStartAt = at + minIntervalMs;
    if (at > now) await sleep(at - now);
  }

  const client = {
    messages: {
      /** @param {any} params */
      stream(params) {
        /** @type {((delta: string) => void)[]} */
        const listeners = [];
        /** @type {{ abort(): void } | null} */
        let current = null;
        let aborted = false;
        const finished = (async () => {
          const deadline = Date.now() + retryBudgetMs;
          for (let attempt = 0; ; attempt++) {
            await slot();
            if (aborted) throw Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
            requests.count++;
            const sentAt = Date.now();
            /** @type {number | null} */
            let firstTokenMs = null;
            const stream = inner.messages.stream(params);
            current = stream;
            stream.on("text", (delta) => {
              if (firstTokenMs === null) firstTokenMs = Date.now() - sentAt;
              for (const listener of listeners) listener(delta);
            });
            try {
              const message = await stream.finalMessage();
              onTiming?.({ firstTokenMs });
              return message;
            } catch (error) {
              const wait = Math.min(60_000, 5000 * 2 ** attempt);
              if (aborted || firstTokenMs !== null || !retryable(error) || Date.now() + wait > deadline) throw error;
              requests.retries++;
              await sleep(wait);
            }
          }
        })();
        finished.catch(() => {});
        return {
          /** @param {"text"} _event @param {(delta: string) => void} listener */
          on(_event, listener) {
            listeners.push(listener);
            return this;
          },
          abort() {
            aborted = true;
            current?.abort();
          },
          finalMessage: () => finished,
        };
      },
    },
  };
  return { client: /** @type {import("../src/llm/types.js").ModelClient} */ (client), requests };
}
