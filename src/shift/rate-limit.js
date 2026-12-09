// @ts-check

/**
 * A fixed-window counter per key, in memory. Used for the public shift pages, where the key is the client address.
 *
 * @param {object} options
 * @param {number} options.max Requests per key and window.
 * @param {number} options.windowMs
 * @param {() => number} [options.now]
 */
export function createRateLimiter({ max, windowMs, now = Date.now }) {
  /** @type {Map<string, { start: number, count: number }>} */
  const windows = new Map();
  return {
    /**
     * Counts one request. False: over the limit, the request must be refused.
     *
     * @param {string} key
     */
    hit(key) {
      const time = now();
      if (windows.size > 10_000) {
        // Bounded memory: an attacker who makes up addresses cannot grow the map without end.
        for (const [other, entry] of windows) if (time - entry.start >= windowMs) windows.delete(other);
        if (windows.size > 10_000) windows.clear();
      }
      const entry = windows.get(key);
      if (!entry || time - entry.start >= windowMs) {
        windows.set(key, { start: time, count: 1 });
        return max >= 1;
      }
      entry.count += 1;
      return entry.count <= max;
    },
  };
}
