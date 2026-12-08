// @ts-check

// Time to the first spoken word is a judging criterion, so every reply is measured: from the caller's
// final `prompt` message to the first `text` token sent back to Twilio (the first one with words in it).
// The last samples of the whole process are kept in a ring buffer; p50 and p95 go to the log at every call end.
// Only numbers are kept here, never anything that was said.

/** How many replies the percentiles cover. */
export const WINDOW_SIZE = 200;

/**
 * The value below which `percent` percent of the samples lie (nearest rank). `null` without samples.
 *
 * @param {readonly number[]} samples
 * @param {number} percent 0 to 100
 */
export function percentile(samples, percent) {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)];
}

/**
 * One reply being timed. Created when the prompt arrives; the first token ends it.
 *
 * @typedef {object} TurnTimer
 * @property {() => number | null} firstToken Call for every token with words. The first call records the
 *   latency in the window and returns it in milliseconds; every later call returns `null`.
 */

/**
 * @param {object} [options]
 * @param {() => number} [options.now] Clock in milliseconds. Tests inject a fake one.
 * @param {number} [options.windowSize]
 */
export function createLatencyMetrics({ now = () => performance.now(), windowSize = WINDOW_SIZE } = {}) {
  /** @type {number[]} */
  const ring = [];
  let next = 0;

  /** @param {number} ms */
  const record = (ms) => {
    ring[next] = ms;
    next = (next + 1) % windowSize;
  };

  return {
    /**
     * A prompt arrived that will be answered: start the clock. A timer that never gets its first token
     * (the reply was interrupted, or replaced by a newer prompt) is dropped and leaves no sample.
     *
     * @returns {TurnTimer}
     */
    startTurn() {
      const startedAt = now();
      let done = false;
      return {
        firstToken() {
          if (done) return null;
          done = true;
          const ms = Math.max(0, Math.round(now() - startedAt));
          record(ms);
          return ms;
        },
      };
    },

    /** p50 and p95 in milliseconds over the last replies. Both `null` before the first one. */
    summary() {
      return { samples: ring.length, p50Ms: percentile(ring, 50), p95Ms: percentile(ring, 95) };
    },
  };
}

/** Shared by all calls of the process. */
export const latency = createLatencyMetrics();
