// @ts-check

// Which customer a caller meets next. A pure function over the list of customers, so it can be tested with a
// made-up list. The server decides; nothing the caller says takes part.

/**
 * @typedef {object} CustomerEntry
 * @property {string} scenario Scenario id, as stored with every shift.
 * @property {number} level The level of this customer: a whole number from 1, in the order of the list.
 */

/**
 * The customer for the next shift.
 * - No history: the first customer of the list.
 * - Otherwise the first customer in list order the caller has not resolved yet.
 * - If the caller resolved every customer: the customer of the most recent shift that was not resolved
 *   (the last failed one), and if there never was one, the last customer of the list.
 *
 * "Resolved" means at least one stored shift against this customer with the outcome `resolved`. Only the latest
 * shifts are kept (see `MAX_SHIFTS_PER_CALLER`), which is plenty for a handful of customers.
 *
 * @template {CustomerEntry} T
 * @param {readonly T[]} customers In level order, not empty.
 * @param {{ recent: readonly { scenario: string, outcome: string }[] } | null} memory What the store knows about the caller, newest shift first.
 * @returns {T}
 */
export function selectCustomer(customers, memory) {
  const first = customers[0];
  const last = customers.at(-1);
  if (!first || !last) throw new Error("There must be at least one customer");
  const shifts = memory?.recent ?? [];
  if (shifts.length === 0) return first;
  const resolved = new Set(shifts.filter((shift) => shift.outcome === "resolved").map((shift) => shift.scenario));
  const open = customers.find((customer) => !resolved.has(customer.scenario));
  if (open) return open;
  const lastFailed = shifts.find((shift) => shift.outcome !== "resolved");
  return customers.find((customer) => customer.scenario === lastFailed?.scenario) ?? last;
}
