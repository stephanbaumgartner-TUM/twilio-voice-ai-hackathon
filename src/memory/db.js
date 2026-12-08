// @ts-check
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";

// Shared access to the libSQL database: a local file, or a free Turso database in production. It
// knows nothing about the tables, so the memory store and later the persistent limit counters can
// both use it. Every call has a time limit, because a phone call must never wait for a database.

/** The longest any database operation may take, in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 1000;

/** A database operation that did not finish in time. */
export class DbTimeoutError extends Error {
  name = "DbTimeoutError";
  code = "TIMEOUT";
}

/**
 * Runs `work`; rejects with `DbTimeoutError` if it takes longer than `ms`. The work itself is not
 * stopped (libSQL cannot cancel a statement), only its result is no longer waited for.
 *
 * @template T
 * @param {() => Promise<T> | T} work
 * @param {number} ms
 * @returns {Promise<T>}
 */
export function withTimeLimit(work, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DbTimeoutError("database operation timed out")), ms);
    Promise.resolve()
      .then(work)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

/**
 * @typedef {object} DbSettings
 * @property {string} [databaseUrl] Turso: `libsql://` or `https://`. Needs `authToken`.
 * @property {string} [authToken]
 * @property {string} [dataDir] Folder of the local database file. Used when there is no `databaseUrl`.
 */

/** Name of the local database file inside `DATA_DIR`. */
export const LOCAL_FILE_NAME = "memory.db";

/** Whether the settings name a database at all. @param {DbSettings} settings */
export const hasDatabase = (settings) => Boolean(settings.databaseUrl || settings.dataDir);

/**
 * A database handle with a time limit on every call. The client is opened on first use, so
 * creating the handle never fails and never waits.
 *
 * @typedef {object} Db
 * @property {(sql: string, args?: import("@libsql/client").InArgs) => Promise<import("@libsql/client").ResultSet>} execute
 * @property {(statements: Array<import("@libsql/client").InStatement>, mode?: import("@libsql/client").TransactionMode) => Promise<import("@libsql/client").ResultSet[]>} batch
 * @property {() => Promise<void>} close Never throws.
 */

/**
 * @param {DbSettings} settings
 * @param {object} [options]
 * @param {number} [options.timeoutMs] Limit per call.
 * @param {(config: import("@libsql/client").Config) => import("@libsql/client").Client} [options.createClient] Tests inject a fake.
 * @returns {Db}
 */
export function openDb(settings, { timeoutMs = DEFAULT_TIMEOUT_MS, createClient: create = createClient } = {}) {
  /** @type {Promise<import("@libsql/client").Client> | null} */
  let opening = null;

  const open = () => {
    if (opening) return opening;
    const mine = (async () => {
      if (settings.databaseUrl) {
        return create({ url: settings.databaseUrl, authToken: settings.authToken });
      }
      if (!settings.dataDir) throw new Error("no database configured");
      await mkdir(settings.dataDir, { recursive: true });
      // `timeout` makes a locked local file wait a moment instead of failing at once.
      return create({ url: pathToFileURL(join(settings.dataDir, LOCAL_FILE_NAME)).href, timeout: timeoutMs });
    })();
    opening = mine;
    // A failed open is not kept: the next call tries again, so one bad moment does not switch the database off.
    mine.catch(() => {
      if (opening === mine) opening = null;
    });
    return mine;
  };

  return {
    execute: (sql, args) => withTimeLimit(async () => (await open()).execute({ sql, args: args ?? [] }), timeoutMs),
    batch: (statements, mode = "write") => withTimeLimit(async () => (await open()).batch(statements, mode), timeoutMs),
    async close() {
      const pending = opening;
      opening = null;
      if (!pending) return;
      try {
        (await withTimeLimit(() => pending, timeoutMs)).close();
      } catch {
        // Never opened, still opening after the time limit, or closing failed: nothing more to do at shutdown.
      }
    },
  };
}
