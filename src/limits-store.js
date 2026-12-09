// @ts-check
import { logError, logEvent } from "./log.js";
import { DEFAULT_TIMEOUT_MS, hasDatabase, openDb } from "./memory/db.js";

// A persistent `CounterStore` for src/limits.js, kept in the libSQL database that already holds the
// caller memory (same settings, same file or free Turso database, no new variable).
//
// The trade-off: a limit check runs in /twiml before the call is answered, so it must never wait for
// a database. `get` and `add` therefore stay synchronous and work on a copy of the counters in memory.
// The copy is loaded once at startup (`init`, bounded by the database's time limit) and every `add`
// is written through afterwards, asynchronously, as the absolute value of the in-memory copy, which is the
// truth once the load succeeded. So a write that timed out here but still committed in the database does no
// harm when it is sent again. A failed write is kept and retried with the next write, so the limits keep
// counting in memory and the database catches up when it is back. A load that failed is retried the same way and merged with what was counted
// meanwhile. The price: a crash between an `add` and its write loses that last increment (a few
// milliseconds of exposure per call end), and two instances sharing one database would each see only
// the other's counts after their next restart. The service runs as one instance.
//
// Only counter names built by src/limits.js are stored: the day, and a keyed caller hash (never a
// phone number). Anything else is kept in memory only.

/** Daily counters older than this many days are deleted. */
export const RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** `minutes:total`, `minutes:<day>`, `calls:<day>:<key>`, `refused:<day>:<key>`, key = 12 hex characters or `anonymous`. */
const NAME_PATTERN = /^(?:minutes:total|minutes:\d{4}-\d{2}-\d{2}|(?:calls|refused):\d{4}-\d{2}-\d{2}:(?:[0-9a-f]{12}|anonymous))$/;
const DAY_PATTERN = /\d{4}-\d{2}-\d{2}/;

/** The day a counter belongs to, or `null` for the total. @param {string} name */
const dayOf = (name) => name.match(DAY_PATTERN)?.[0] ?? null;

/**
 * @typedef {import("./limits.js").CounterStore & { init: () => Promise<void>, flush: () => Promise<void>, close: () => Promise<void> }} PersistentCounterStore
 */

/**
 * @param {Pick<import("./memory/db.js").Db, "execute" | "batch"> & Partial<Pick<import("./memory/db.js").Db, "close">>} db
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @returns {PersistentCounterStore}
 */
export function createPersistentStore(db, { now = Date.now } = {}) {
  /** The counters as the process sees them: what the database held at the load plus everything added since. @type {Map<string, number>} */
  const counters = new Map();
  /** Increments that are not in the database yet. @type {Map<string, number>} */
  const pending = new Map();
  let loaded = false;
  let tableReady = false;
  /** All database work runs one after the other. */
  let chain = Promise.resolve();
  /** One `error` line per failing stretch, not one per call. */
  let failing = false;
  /** The UTC day of the last cleanup of old daily counters. */
  let cleanedDay = "";

  /** @param {unknown} error @param {string} where */
  const failed = (error, where) => {
    if (failing) return;
    failing = true;
    logError(where, error);
  };

  /** @template T @param {() => Promise<T>} work @returns {Promise<T | undefined>} */
  const enqueue = (work) => {
    const run = chain.then(work, work);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch(() => undefined);
  };

  async function ensureTable() {
    if (tableReady) return;
    await db.execute(
      "CREATE TABLE IF NOT EXISTS limit_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL, day TEXT)",
    );
    tableReady = true;
  }

  /** Deletes daily counters older than RETENTION_DAYS, in the database and in memory. Once a day. */
  async function cleanUp() {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (cleanedDay === today) return;
    const cutoff = new Date(now() - RETENTION_DAYS * DAY_MS).toISOString().slice(0, 10);
    await db.execute("DELETE FROM limit_counters WHERE day IS NOT NULL AND day < ?", [cutoff]);
    for (const name of counters.keys()) {
      const day = dayOf(name);
      if (day !== null && day < cutoff && !pending.has(name)) counters.delete(name);
    }
    cleanedDay = today;
  }

  async function load() {
    await ensureTable();
    await cleanUp();
    const { rows } = await db.execute("SELECT name, value FROM limit_counters");
    // What was counted while the database was out of reach is in `pending`, not in the rows.
    counters.clear();
    for (const row of rows) counters.set(String(row.name), Number(row.value));
    for (const [name, amount] of pending) counters.set(name, (counters.get(name) ?? 0) + amount);
    loaded = true;
  }

  async function writePending() {
    if (pending.size === 0) return;
    await ensureTable();
    const sent = new Map(pending);
    await db.batch(
      [...sent.keys()].map((name) => ({
        sql: "INSERT INTO limit_counters (name, value, day) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
        args: [name, counters.get(name) ?? 0, dayOf(name)],
      })),
      "write",
    );
    for (const [name, amount] of sent) {
      const rest = (pending.get(name) ?? 0) - amount;
      if (rest === 0) pending.delete(name);
      else pending.set(name, rest);
    }
  }

  /** Loads if that is still missing, then writes what is pending. Never throws. */
  function sync() {
    return enqueue(async () => {
      try {
        if (!loaded) await load();
        else await cleanUp();
        await writePending();
        failing = false;
      } catch (error) {
        failed(error, "limits_store");
      }
    });
  }

  return {
    get: (name) => counters.get(name) ?? 0,
    add: (name, amount) => {
      const value = (counters.get(name) ?? 0) + amount;
      counters.set(name, value);
      if (NAME_PATTERN.test(name)) {
        pending.set(name, (pending.get(name) ?? 0) + amount);
        void sync();
      }
      return value;
    },
    /** Loads the counters. Never throws; on failure the counters start empty and are merged in later. */
    async init() {
      await sync();
    },
    flush: async () => {
      await sync();
    },
    async close() {
      await sync();
      await db.close?.();
    },
  };
}

/**
 * The store for this process: persistent when a database is configured, else in memory.
 * Logs once which one it is (`limits_store`, no content).
 *
 * @param {import("./memory/db.js").DbSettings} settings `config.memory`
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {Parameters<typeof openDb>[1]} [options.dbOptions] Tests inject a fake client factory.
 * @returns {Promise<import("./limits.js").CounterStore & { close?: () => Promise<void> }>}
 */
export async function createCounterStore(settings, { now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS, dbOptions = {} } = {}) {
  const { createMemoryStore } = await import("./limits.js");
  if (!hasDatabase(settings)) {
    logEvent("limits_store", { store: "memory" });
    return createMemoryStore();
  }
  const store = createPersistentStore(openDb(settings, { timeoutMs, ...dbOptions }), { now });
  await store.init();
  logEvent("limits_store", { store: "database" });
  return store;
}
