// @ts-check
import { callerKey as keyOf } from "../log.js";
import * as dana from "../characters/customer-dana.js";
import * as june from "../characters/customer-june.js";
import * as walter from "../characters/customer-walter.js";
import * as supervisor from "../characters/supervisor.js";
import { withTimeLimit } from "../memory/db.js";
import { selectCustomer } from "./levels.js";

// What /twiml works out before the call connects, and what the call session needs once it does: who the caller
// is (a keyed hash, or nobody), which customer they meet and what the supervisor says first. `/twiml` has to
// answer with the greeting, so the plan is made there and handed to the WebSocket of the same call by its SID.

/** The customers in level order, each with the built-in case they call about (`selectCustomer` in levels.js chooses). */
export const CUSTOMERS = [dana, walter, june].map((customer, index) => ({ scenario: customer.SCENARIO.id, level: index + 1, name: customer.NAME }));

/** The longest /twiml waits for the memory, on top of the store's own limit. Past it the caller is a first-time caller. */
export const PLAN_TIMEOUT_MS = 1500;
/** A plan nobody claims (the call never connected) is dropped after this long. */
const PLAN_TTL_MS = 2 * 60_000;
const MAX_PLANS = 1000;

/**
 * @typedef {object} CallPlan
 * @property {string} greeting What the supervisor says first (the TwiML welcome greeting).
 * @property {string | null} key Keyed hash of the caller's number, or `null` for a caller without a number: nothing is stored for them.
 * @property {{ scenario: string, level: number, name: string }} customer
 * @property {"resolved" | "walked_out" | "timeout" | null} previous The result of the caller's last shift against this same customer, or `null` if they meet her for the first time.
 */

/** @typedef {CallPlan["previous"]} Previous */

/** Only a real E.164 number identifies a caller. "anonymous", "Restricted", "client:..." and the like do not. */
const E164 = /^\+[1-9]\d{6,14}$/;
/** Numbers Twilio sends in place of a withheld caller ID. They are shared by many people, so nothing is stored for them. */
const WITHHELD_NUMBERS = new Set(["+266696687", "+86282452253", "+8656696", "+7378742833", "+2562533"]);

/**
 * @param {unknown} from
 * @returns {string | null}
 */
function memoryKey(from) {
  if (typeof from !== "string" || !E164.test(from) || WITHHELD_NUMBERS.has(from)) return null;
  return keyOf(from);
}

/**
 * The plan of a caller the server knows nothing about.
 *
 * @param {unknown} from
 * @returns {CallPlan}
 */
export function firstTimePlan(from) {
  return { greeting: supervisor.FIRST_TIME_GREETING, key: memoryKey(from), customer: /** @type {CallPlan["customer"]} */ (CUSTOMERS[0]), previous: null };
}

/**
 * @param {object} options
 * @param {import("../memory/store.js").MemoryStore | null} [options.memory] Without a store every caller is a first-time caller.
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 */
export function createCallPlanner({ memory = null, now = Date.now, timeoutMs = PLAN_TIMEOUT_MS } = {}) {
  /** @type {Map<string, { plan: CallPlan, at: number }>} */
  const plans = new Map();

  return {
    /**
     * Reads the caller from the memory and plans the call. Never throws and never waits longer than `timeoutMs`:
     * if anything fails, the caller is treated as a first-time caller.
     *
     * @param {unknown} callSid
     * @param {unknown} from
     * @returns {Promise<CallPlan>}
     */
    async prepare(callSid, from) {
      let plan = firstTimePlan(from);
      const key = plan.key;
      if (memory && key) {
        try {
          const history = await withTimeLimit(() => memory.getCaller(key), timeoutMs);
          if (history && history.recent.length > 0) plan = returningPlan(plan, history);
        } catch {
          // The store logs its own failures; the call goes on as a first call.
        }
      }
      if (typeof callSid === "string" && callSid !== "") {
        const time = now();
        for (const [sid, entry] of plans) if (time - entry.at > PLAN_TTL_MS) plans.delete(sid);
        while (plans.size >= MAX_PLANS) plans.delete(/** @type {string} */ (plans.keys().next().value));
        plans.set(callSid, { plan, at: time });
      }
      return plan;
    },

    /**
     * The plan /twiml made for this call, once. A call that never went through /twiml here gets the first-time
     * plan without a key: nothing is stored for it and nothing is deleted.
     *
     * @param {unknown} callSid
     * @param {unknown} from
     * @returns {CallPlan}
     */
    claim(callSid, from) {
      const entry = typeof callSid === "string" ? plans.get(callSid) : undefined;
      if (typeof callSid === "string") plans.delete(callSid);
      return entry && entry.plan.key === memoryKey(from) ? entry.plan : { ...firstTimePlan(from), key: null };
    },
  };
}

/**
 * @param {CallPlan} plan The first-time plan, for the key.
 * @param {import("../memory/store.js").CallerMemory} history
 * @returns {CallPlan}
 */
function returningPlan(plan, history) {
  const customer = selectCustomer(CUSTOMERS, history);
  const last = /** @type {import("../memory/store.js").StoredShift} */ (history.recent[0]);
  const met = history.recent.find((shift) => shift.scenario === customer.scenario);
  return {
    ...plan,
    customer,
    previous: met?.outcome ?? null,
    greeting: supervisor.returningGreeting({
      shifts: history.shifts,
      lastOutcome: last.outcome,
      lastTip: history.lastTip,
      // Met before at all, not only last time: otherwise Ruth says "new" and the customer says "hello again".
      sameCustomer: Boolean(met),
    }),
  };
}
