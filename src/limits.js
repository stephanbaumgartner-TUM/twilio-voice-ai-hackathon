// @ts-check
import { config } from "./config.js";
import { callerKey as keyOf, logEvent, shortSid } from "./log.js";
import { latency as sharedLatency } from "./metrics.js";

// What a public phone number may cost. The Twilio promo credit is the whole budget (CLAUDE.md, rule zero),
// so every call is admitted here, before ConversationRelay starts, and every minute is counted.
//
// Counters live behind a tiny store interface. `createMemoryStore` below keeps them in the process (a
// restart resets them); src/limits-store.js persists them in the libSQL database of the caller memory.
//
// Twilio bills per started minute, so a finished call adds ceil(seconds / 60) minutes (at least one)
// to the daily and the total counter. A call that is answered with <Say> and hung up adds one minute.
// A rejected call adds nothing.

/**
 * @typedef {object} CounterStore
 * @property {(key: string) => number} get
 * @property {(key: string, amount: number) => number} add Returns the new value.
 */

/** @returns {CounterStore} */
export function createMemoryStore() {
  /** @type {Map<string, number>} */
  const counters = new Map();
  return {
    get: (key) => counters.get(key) ?? 0,
    add: (key, amount) => {
      const value = (counters.get(key) ?? 0) + amount;
      counters.set(key, value);
      return value;
    },
  };
}

/** How long an admitted call may wait for its WebSocket before its slot is given back. */
const ORPHAN_MS = 60_000;

const SAY_TOMORROW = "Thanks for calling! The training line is full for today, so please call again tomorrow.";
const SAY_BUDGET = "Thanks for calling! The training line has used up its time for now, so please check back later.";

/**
 * @typedef {{ action: "allow" } | { action: "say", sentence: string } | { action: "reject" }} Admission
 */

/**
 * @param {object} [options]
 * @param {typeof config.limits} [options.limits]
 * @param {CounterStore} [options.store]
 * @param {() => number} [options.now] Clock in milliseconds. Tests inject a fake one.
 * @param {(number: unknown) => string} [options.callerKey]
 * @param {readonly string[]} [options.teamNumbers] Exempt from the per-caller limit only.
 * @param {typeof setTimeout} [options.setTimer]
 * @param {typeof clearTimeout} [options.clearTimer]
 * @param {number} [options.orphanMs]
 * @param {Pick<typeof sharedLatency, "summary">} [options.latency] Where `call_ended` takes p50 and p95 from.
 */
export function createLimits({
  limits = config.limits,
  store = createMemoryStore(),
  now = Date.now,
  callerKey = keyOf,
  teamNumbers = config.teamTestNumbers,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  orphanMs = ORPHAN_MS,
  latency = sharedLatency,
} = {}) {
  const teamKeys = new Set(teamNumbers.map((number) => callerKey(number)));
  // The minutes a call of maximum length is billed for. The cutoff runs from the WebSocket's `setup`,
  // and closing the call takes a moment more, so a call cut off at 240 seconds is billed as 5 minutes.
  const maxCallMinutes = Math.ceil(limits.maxCallSeconds / 60) + 1;
  /**
   * `named`: the request carried a call SID. An entry without one has a made-up id and can never connect.
   *
   * @type {Map<string, { key: string, day: string, startedAt: number, orphanTimer: NodeJS.Timeout | null, connected: boolean, named: boolean }>}
   */
  const active = new Map();
  let anonymousCalls = 0;

  const today = () => new Date(now()).toISOString().slice(0, 10);
  const dayMinutes = (/** @type {string} */ day) => store.get(`minutes:${day}`);
  const totalMinutes = () => store.get("minutes:total");

  /** @param {string} id @param {string} key @param {string} limit @param {string} action @param {string} day */
  const hit = (id, key, limit, action, day) =>
    logEvent("limit_hit", {
      callId: id,
      caller: key,
      limit,
      action,
      callsToday: store.get(`calls:${day}:${key}`),
      minutesToday: dayMinutes(day),
      minutesTotal: totalMinutes(),
      concurrent: active.size,
    });

  /**
   * Decides whether a call that Twilio just announced may start. An admitted call counts as running
   * until `end` (or until nobody connects within a minute).
   *
   * @param {{ callSid?: unknown, from?: unknown }} call
   * @returns {Admission}
   */
  function admit({ callSid, from }) {
    const named = typeof callSid === "string" && callSid !== "";
    const sid = named ? /** @type {string} */ (callSid) : `unknown-${++anonymousCalls}`;
    const id = shortSid(sid);
    const key = callerKey(from);
    const day = today();

    const known = active.get(sid);
    if (known) {
      // Twilio asks again for a call it already asked about when its first request timed out or the
      // number's fallback URL redirects here. While the call is waited for or running it is counted
      // once: no second slot and no second entry in the caller's count. Only the wait for its
      // WebSocket starts again, and at most until twice the usual wait after the first request, so
      // repeating a request cannot hold a slot for good. A call that is already connected stays as it
      // is, so `connect` keeps refusing a second socket for it.
      if (!known.connected) {
        if (known.orphanTimer) clearTimer(known.orphanTimer);
        const left = Math.max(0, known.startedAt + 2 * orphanMs - now());
        known.orphanTimer = setTimer(() => end(sid, maxCallMinutes), Math.min(orphanMs, left));
        known.orphanTimer.unref?.();
      }
      return { action: "allow" };
    }

    if (active.size >= limits.maxConcurrentCalls) {
      hit(id, key, "concurrent_calls", "reject", day);
      return { action: "reject" };
    }

    // Running calls have not added their minutes yet, so room is kept for a full-length call of each.
    const reserved = (active.size + 1) * maxCallMinutes;
    /** @type {string | null} */
    let exceeded = null;
    let sentence = SAY_TOMORROW;
    if (limits.totalCallMinutesBudget > 0 && totalMinutes() + reserved > limits.totalCallMinutesBudget) {
      exceeded = "total_call_minutes";
      sentence = SAY_BUDGET;
    } else if (dayMinutes(day) + reserved > limits.maxCallMinutesPerDay) {
      exceeded = "call_minutes_per_day";
    } else if (!teamKeys.has(key) && store.get(`calls:${day}:${key}`) >= limits.maxCallsPerCallerPerDay) {
      exceeded = "calls_per_caller_per_day";
    }

    if (exceeded) {
      // The first refusal of a caller per day is spoken: the call is answered and billed one minute.
      // Every later one is rejected, which costs nothing.
      // A spoken refusal must itself fit the budgets, so many different callers cannot overshoot them.
      const sayFits =
        dayMinutes(day) + active.size * maxCallMinutes + 1 <= limits.maxCallMinutesPerDay &&
        (limits.totalCallMinutesBudget === 0 ||
          totalMinutes() + active.size * maxCallMinutes + 1 <= limits.totalCallMinutesBudget);
      if (sayFits && store.add(`refused:${day}:${key}`, 1) === 1) {
        store.add(`minutes:${day}`, 1);
        store.add("minutes:total", 1);
        hit(id, key, exceeded, "say", day);
        return { action: "say", sentence };
      }
      hit(id, key, exceeded, "reject", day);
      return { action: "reject" };
    }

    store.add(`calls:${day}:${key}`, 1);
    // A call whose WebSocket never showed up may still be running somewhere: charge it in full.
    const orphanTimer = setTimer(() => end(sid, maxCallMinutes), orphanMs);
    orphanTimer.unref?.();
    active.set(sid, { key, day, startedAt: now(), orphanTimer, connected: false, named });
    return { action: "allow" };
  }

  /**
   * The WebSocket of a call sent `setup`: may this call connect now? True exactly once per admitted call:
   * only if `admit` answered `allow` for this SID, nobody has connected for it yet, and the wait for it
   * has not run out (an expired admission is gone, see `orphanMs`). The wait is over once it is true.
   * Anything else, such as an unknown SID, one that is already connected, or the made-up id of a request
   * that came without a SID, gets false and changes nothing.
   *
   * @param {unknown} callSid
   * @returns {boolean}
   */
  function connect(callSid) {
    const call = typeof callSid === "string" ? active.get(callSid) : undefined;
    if (!call || call.connected || !call.named) return false;
    call.connected = true;
    if (call.orphanTimer) clearTimer(call.orphanTimer);
    call.orphanTimer = null;
    return true;
  }

  /**
   * The call is over (its WebSocket closed, or it never connected): free its slot and count its minutes.
   *
   * @param {unknown} callSid
   * @param {number} [chargedMinutes] Minutes to charge instead of the measured duration.
   * @param {{ outcome: string, turns: number }} [summary] How the call went, from the call session.
   *   Missing for a call that never connected.
   */
  function end(callSid, chargedMinutes, summary) {
    const call = typeof callSid === "string" ? active.get(callSid) : undefined;
    if (typeof callSid !== "string" || !call) return;
    active.delete(callSid);
    if (call.orphanTimer) clearTimer(call.orphanTimer);
    const minutes = chargedMinutes ?? Math.max(1, Math.ceil((now() - call.startedAt) / 60_000));
    store.add(`minutes:${call.day}`, minutes);
    store.add("minutes:total", minutes);
    // One line per call: the minutes this call was billed and the latency of the last replies of the process.
    const { samples, p50Ms, p95Ms } = latency.summary();
    logEvent("call_ended", {
      callId: shortSid(callSid),
      caller: call.key,
      outcome: summary?.outcome ?? "never_connected",
      durationSeconds: Math.round((now() - call.startedAt) / 1000),
      turns: summary?.turns ?? 0,
      p50Ms,
      p95Ms,
      latencySamples: samples,
      minutes,
      callsToday: store.get(`calls:${call.day}:${call.key}`),
      minutesToday: dayMinutes(call.day),
      minutesTotal: totalMinutes(),
      concurrent: active.size,
    });
  }

  return {
    admit,
    connect,
    end,
    maxCallMs: limits.maxCallSeconds * 1000,
    closingLeadMs: limits.closingLeadSeconds * 1000,
    /** Number of calls running now. */
    get running() {
      return active.size;
    },
  };
}
