// @ts-check

/**
 * Nearest-rank percentile.
 *
 * @param {number[]} values
 * @param {number} p Between 0 and 100.
 * @returns {number | null} `null` for an empty list.
 */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return /** @type {number} */ (sorted[rank - 1]);
}

/**
 * @param {(number | null)[]} timesToFirstToken Milliseconds, one per reply; `null` for a reply without a token.
 */
export function summarizeLatency(timesToFirstToken) {
  const measured = /** @type {number[]} */ (timesToFirstToken.filter((value) => value !== null));
  return { turns: timesToFirstToken.length, p50: percentile(measured, 50), p95: percentile(measured, 95) };
}
