// @ts-check

// Wraps a model client for the scenario evaluation: requests are spaced to stay under the free tier's
// requests-per-minute limit, and a request that is refused for rate limit or overload before its first token is
// tried again instead of failing. A request that times out before its first token (the free tier sometimes sends
// nothing at all) is tried again once. On a phone call waiting is worse than the fallback line; in an evaluation the
// fallback line would only measure the rate limit, not the characters.

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Raised when the provider only answers 429: the daily quota is used up, which is not the characters' fault. */
export class QuotaExhaustedError extends Error {
  constructor() {
    super("The model provider keeps answering 429: the quota is exhausted.");
    this.name = "QuotaExhaustedError";
    this.status = 429;
  }
}

/** @param {unknown} error */
const retryable = (error) => {
  const status = /** @type {{ status?: unknown }} */ (error)?.status;
  return status === 429 || (typeof status === "number" && status >= 500);
};

/** @param {unknown} error */
const timedOut = (error) => /** @type {{ code?: unknown }} */ (error)?.code === "timeout";

/**
 * @param {import("../src/llm/types.js").ModelClient} inner
 * @param {object} options
 * @param {number} options.minIntervalMs At least this long between the starts of two requests.
 * @param {number} options.retryBudgetMs How long one request may keep retrying.
 * @param {number} [options.quotaPatienceMs] Give up when the provider has answered nothing but 429 for this long
 *   (counted over all requests, reset by any answer). A per-minute limit clears within a minute, so a request
 *   that is still refused after a minute and a half means the daily quota. Without it a request retries until
 *   its own budget is used up.
 * @param {number} [options.baseWaitMs] First wait between two tries; it doubles up to a minute. Tests make it small.
 * @param {(sample: { firstTokenMs: number | null }) => void} [options.onTiming] Per request that succeeded, from the
 *   moment it was sent (after spacing and retry waits) to the first text.
 */
export function rateLimited(inner, { minIntervalMs, retryBudgetMs, quotaPatienceMs, baseWaitMs = 5000, onTiming }) {
  let nextStartAt = 0;
  const requests = { count: 0, retries: 0 };
  // Kept apart from `requests`, which is only counts. `exhausted` stays true: every later request fails at once
  // without touching the network, so the run ends quickly whatever the callers do with the error.
  const quota = { exhausted: false };
  /** Start of the current unbroken run of 429 answers. @type {number | null} */
  let refusedSince = null;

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
          let timeoutRetried = false;
          for (let attempt = 0; ; attempt++) {
            if (quota.exhausted) throw new QuotaExhaustedError();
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
              refusedSince = null;
              onTiming?.({ firstTokenMs });
              return message;
            } catch (error) {
              const wait = Math.min(60_000, baseWaitMs * 2 ** attempt);
              if (firstTokenMs === null && /** @type {{ status?: unknown }} */ (error)?.status === 429) {
                refusedSince ??= sentAt;
                if (quotaPatienceMs !== undefined && Date.now() + wait - refusedSince > quotaPatienceMs) {
                  quota.exhausted = true;
                  throw new QuotaExhaustedError();
                }
              } else {
                refusedSince = null;
              }
              // A timeout is tried again once only: a provider that stalls twice in a row is a real finding.
              const again = retryable(error) || (timedOut(error) && !timeoutRetried);
              if (aborted || firstTokenMs !== null || !again || Date.now() + wait > deadline) throw error;
              if (timedOut(error)) timeoutRetried = true;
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
  return { client: /** @type {import("../src/llm/types.js").ModelClient} */ (client), requests, quota };
}
