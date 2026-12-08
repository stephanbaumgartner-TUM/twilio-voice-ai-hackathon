// @ts-check
import { logError, logEvent } from "../log.js";
import { DEFAULT_TIMEOUT_MS, hasDatabase, openDb, withTimeLimit } from "./db.js";

// What the service remembers about a returning caller: numbers only, under the keyed hash of the
// number (`callerKey` in src/log.js). No phone number, no transcript, nothing a caller or a model
// said. Every operation has a time limit and never throws: when the database fails or is slow, the
// call goes on without memory. The store is not used by the call flow yet (LEG-34).

/** Shifts are kept this long, counted from the last shift of the caller. */
export const RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The most recent shifts kept per caller. */
export const MAX_SHIFTS_PER_CALLER = 20;

export const OUTCOMES = /** @type {const} */ (["resolved", "walked_out", "timeout"]);

/**
 * What the server knows about a finished shift. Every field is checked by `validateShift`.
 *
 * @typedef {object} Shift
 * @property {string} scenario Scenario id, for example `late-delivery`.
 * @property {"resolved" | "walked_out" | "timeout"} outcome
 * @property {number} level Level of the shift, a whole number from 1.
 * @property {number} startMood 0 (calm) to 10.
 * @property {number} endMood 0 (calm) to 10.
 * @property {Record<string, number>} signals How often each signal was counted.
 * @property {string} [tip] Id of the tip the supervisor gave: a short fixed label chosen by the server, never text.
 */

/**
 * @typedef {Shift & { at: number }} StoredShift `at`: when the shift was recorded, milliseconds since 1970.
 */

/**
 * @typedef {object} CallerMemory
 * @property {number} shifts How many shifts the caller has recorded in total.
 * @property {number} maxLevel The highest level reached.
 * @property {string | null} lastTip Tip id of the most recent shift that had one.
 * @property {StoredShift[]} recent The latest shifts, newest first.
 */

/**
 * @typedef {object} MemoryStore
 * @property {() => Promise<void>} init Creates the tables and deletes data older than 90 days. Never throws. Safe to call again: the server does so once a day.
 * @property {(key: string) => Promise<CallerMemory | null>} getCaller `null`: unknown caller, no key, or the database failed.
 * @property {(key: string, shift: Shift) => Promise<boolean>} recordShift `true` if stored. Never throws.
 * @property {(key: string) => Promise<boolean>} forgetCaller Deletes everything about the caller. `true` if it went through.
 * @property {() => Promise<void>} close
 */

/** callerKey() gives twelve hex characters. Anything else, a phone number for one, is not a key. */
const KEY_PATTERN = /^[0-9a-f]{12}$/;
/** Ids start with a letter, so a string of digits (a phone number, say) is never an id. */
const ID_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/;
const SIGNAL_PATTERN = /^[a-z][a-z_]{0,29}$/;

/**
 * The key to use, or `null` for callers without memory: no key, `anonymous` and everything that is not a keyed hash.
 *
 * @param {unknown} key
 * @returns {string | null}
 */
const usableKey = (key) => (typeof key === "string" && KEY_PATTERN.test(key) ? key : null);

/** @param {unknown} value @param {number} min @param {number} max */
const isInteger = (value, min, max) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
/** @param {unknown} value */
const isMood = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10;
/** A plain object: no array, no Map, no class instance. @param {unknown} value */
const isPlain = (value) =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * Checks a shift and returns a clean copy, or `null` if anything is off. Only ids, known outcome
 * values and numbers pass, so free text cannot be stored.
 *
 * @param {unknown} shift
 * @returns {Shift | null}
 */
export function validateShift(shift) {
  try {
    return checkShift(shift);
  } catch {
    // An object that throws when it is read (a getter, a proxy) is as invalid as any other.
    return null;
  }
}

/**
 * @param {unknown} shift
 * @returns {Shift | null}
 */
function checkShift(shift) {
  if (!isPlain(shift)) return null;
  const { scenario, outcome, level, startMood, endMood, signals, tip, ...rest } = /** @type {Record<string, unknown>} */ (shift);
  if (Object.keys(rest).length > 0) return null;
  if (typeof scenario !== "string" || !ID_PATTERN.test(scenario)) return null;
  if (typeof outcome !== "string" || !OUTCOMES.includes(/** @type {any} */ (outcome))) return null;
  if (!isInteger(level, 1, 99) || !isMood(startMood) || !isMood(endMood)) return null;
  if (tip !== undefined && (typeof tip !== "string" || !ID_PATTERN.test(tip))) return null;
  if (!isPlain(signals)) return null;
  const entries = Object.entries(/** @type {object} */ (signals));
  if (entries.length > 20) return null;
  /** @type {Record<string, number>} */
  const counted = {};
  for (const [name, count] of entries) {
    if (!SIGNAL_PATTERN.test(name) || !isInteger(count, 0, 1000)) return null;
    counted[name] = count;
  }
  return {
    scenario,
    outcome: /** @type {Shift["outcome"]} */ (outcome),
    level: /** @type {number} */ (level),
    startMood: /** @type {number} */ (startMood),
    endMood: /** @type {number} */ (endMood),
    signals: counted,
    ...(tip === undefined ? {} : { tip }),
  };
}

/**
 * Memory that lives in the process and is lost on restart. The default when no database is configured.
 *
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @returns {MemoryStore}
 */
export function createInMemoryStore({ now = Date.now } = {}) {
  /** @type {Map<string, StoredShift[]>} Oldest first. */
  const callers = new Map();
  /** @type {Map<string, { shifts: number, maxLevel: number }>} */
  const totals = new Map();
  let warned = false;

  return {
    async init() {
      if (!warned) {
        warned = true;
        logEvent(
          "config_warning",
          { reason: "No database is configured: memory of callers is kept in the process and is lost on restart" },
          "warn",
        );
      }
      // The server calls this again once a day, so a long-running process forgets old shifts too.
      const cutoff = now() - RETENTION_DAYS * DAY_MS;
      for (const [id, list] of callers) {
        const kept = list.filter((shift) => shift.at >= cutoff);
        if (kept.length > 0) {
          callers.set(id, kept);
        } else {
          callers.delete(id);
          totals.delete(id);
        }
      }
    },
    async getCaller(key) {
      const id = usableKey(key);
      const total = id && totals.get(id);
      if (!id || !total) return null;
      const cutoff = now() - RETENTION_DAYS * DAY_MS;
      const recent = (callers.get(id) ?? []).filter((shift) => shift.at >= cutoff).reverse();
      if (recent.length === 0) return null;
      return { ...total, lastTip: recent.find((shift) => shift.tip)?.tip ?? null, recent: structuredClone(recent) };
    },
    async recordShift(key, shift) {
      const id = usableKey(key);
      const clean = validateShift(shift);
      if (!id || !clean) {
        if (id) logEvent("memory_rejected", { reason: "shift data is invalid and was not stored" }, "warn");
        return false;
      }
      const list = callers.get(id) ?? [];
      list.push({ ...clean, at: now() });
      callers.set(id, list.slice(-MAX_SHIFTS_PER_CALLER));
      const total = totals.get(id) ?? { shifts: 0, maxLevel: 0 };
      totals.set(id, { shifts: total.shifts + 1, maxLevel: Math.max(total.maxLevel, clean.level) });
      return true;
    },
    async forgetCaller(key) {
      const id = usableKey(key);
      if (!id) return false;
      callers.delete(id);
      totals.delete(id);
      return true;
    },
    async close() {},
  };
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS callers (
    key TEXT PRIMARY KEY,
    shifts INTEGER NOT NULL,
    max_level INTEGER NOT NULL,
    last_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    at INTEGER NOT NULL,
    scenario TEXT NOT NULL,
    outcome TEXT NOT NULL,
    level INTEGER NOT NULL,
    start_mood REAL NOT NULL,
    end_mood REAL NOT NULL,
    signals TEXT NOT NULL,
    tip TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS shifts_by_key ON shifts (key, id)",
];

/**
 * Memory in a libSQL database: a file locally and in tests, a free Turso database in production.
 *
 * @param {import("./db.js").Db} db
 * @param {object} [options]
 * @param {() => number} [options.now] Clock in milliseconds. Tests inject a fake one.
 * @param {number} [options.timeoutMs] The limit the database was opened with; also bounds `init`.
 * @returns {MemoryStore}
 */
export function createLibsqlStore(db, { now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  /** Whether the tables are known to exist. If `init` failed, the next operation creates them. */
  let ready = false;
  const ensureTables = async () => {
    if (ready) return;
    await db.batch(SCHEMA, "write");
    ready = true;
  };

  /**
   * Runs one database operation. Any failure, a timeout included, is logged once without content and
   * turned into `fallback`.
   *
   * @template T
   * @param {string} action
   * @param {() => Promise<T>} work
   * @param {T} fallback
   * @returns {Promise<T>}
   */
  async function guarded(action, work, fallback) {
    try {
      return await withTimeLimit(work, timeoutMs);
    } catch (error) {
      logError("memory", error, { action });
      return fallback;
    }
  }

  return {
    init: () =>
      guarded(
        "init",
        async () => {
          const cutoff = now() - RETENTION_DAYS * DAY_MS;
          await db.batch(
            [
              ...SCHEMA,
              { sql: "DELETE FROM shifts WHERE at < ?", args: [cutoff] },
              { sql: "DELETE FROM callers WHERE last_at < ?", args: [cutoff] },
              { sql: "DELETE FROM shifts WHERE key NOT IN (SELECT key FROM callers)", args: [] },
            ],
            "write",
          );
          ready = true;
        },
        undefined,
      ),

    async getCaller(key) {
      const id = usableKey(key);
      if (!id) return null;
      return guarded(
        "get_caller",
        async () => {
          await ensureTables();
          const [callerRows, shiftRows] = await db.batch(
            [
              { sql: "SELECT shifts, max_level FROM callers WHERE key = ? AND last_at >= ?", args: [id, now() - RETENTION_DAYS * DAY_MS] },
              {
                sql: `SELECT at, scenario, outcome, level, start_mood, end_mood, signals, tip
                      FROM shifts WHERE key = ? AND at >= ? ORDER BY id DESC LIMIT ?`,
                args: [id, now() - RETENTION_DAYS * DAY_MS, MAX_SHIFTS_PER_CALLER],
              },
            ],
            "read",
          );
          const row = callerRows.rows[0];
          if (!row) return null;
          const recent = shiftRows.rows.map((r) => ({
            at: Number(r.at),
            scenario: String(r.scenario),
            outcome: /** @type {Shift["outcome"]} */ (String(r.outcome)),
            level: Number(r.level),
            startMood: Number(r.start_mood),
            endMood: Number(r.end_mood),
            signals: /** @type {Record<string, number>} */ (JSON.parse(String(r.signals))),
            ...(r.tip === null ? {} : { tip: String(r.tip) }),
          }));
          return {
            shifts: Number(row.shifts),
            maxLevel: Number(row.max_level),
            lastTip: recent.find((shift) => shift.tip)?.tip ?? null,
            recent,
          };
        },
        null,
      );
    },

    async recordShift(key, shift) {
      const id = usableKey(key);
      const clean = validateShift(shift);
      if (!id || !clean) {
        if (id) logEvent("memory_rejected", { reason: "shift data is invalid and was not stored" }, "warn");
        return false;
      }
      const at = now();
      return guarded(
        "record_shift",
        async () => {
          await ensureTables();
          await db.batch(
            [
              {
                sql: `INSERT INTO callers (key, shifts, max_level, last_at) VALUES (?, 1, ?, ?)
                      ON CONFLICT(key) DO UPDATE SET shifts = shifts + 1,
                        max_level = MAX(max_level, excluded.max_level), last_at = MAX(last_at, excluded.last_at)`,
                args: [id, clean.level, at],
              },
              {
                sql: `INSERT INTO shifts (key, at, scenario, outcome, level, start_mood, end_mood, signals, tip)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                args: [id, at, clean.scenario, clean.outcome, clean.level, clean.startMood, clean.endMood, JSON.stringify(clean.signals), clean.tip ?? null],
              },
              {
                sql: `DELETE FROM shifts WHERE key = ? AND id NOT IN
                      (SELECT id FROM shifts WHERE key = ? ORDER BY id DESC LIMIT ?)`,
                args: [id, id, MAX_SHIFTS_PER_CALLER],
              },
            ],
            "write",
          );
          return true;
        },
        false,
      );
    },

    async forgetCaller(key) {
      const id = usableKey(key);
      if (!id) return false;
      return guarded(
        "forget_caller",
        async () => {
          await ensureTables();
          await db.batch(
            [
              { sql: "DELETE FROM shifts WHERE key = ?", args: [id] },
              { sql: "DELETE FROM callers WHERE key = ?", args: [id] },
            ],
            "write",
          );
          return true;
        },
        false,
      );
    },

    async close() {
      await db.close();
    },
  };
}

/**
 * The store the settings ask for: libSQL when a database is configured, else in memory.
 *
 * @param {import("./db.js").DbSettings} settings `config.memory`
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {Parameters<typeof openDb>[1]} [options.dbOptions] Tests inject a fake client factory.
 * @returns {MemoryStore}
 */
export function createMemoryStore(settings, { now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS, dbOptions = {} } = {}) {
  if (!hasDatabase(settings)) return createInMemoryStore({ now });
  return createLibsqlStore(openDb(settings, { timeoutMs, ...dbOptions }), { now, timeoutMs });
}

