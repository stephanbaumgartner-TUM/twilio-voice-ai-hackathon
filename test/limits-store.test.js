// @ts-check
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLimits } from "../src/limits.js";
import { createCounterStore, createPersistentStore, RETENTION_DAYS } from "../src/limits-store.js";
import { callerKey } from "../src/log.js";
import { openDb } from "../src/memory/db.js";
import { captureLogs, parseLogs } from "./capture-logs.js";

const NUMBER = "+15555550160";
const key = (/** @type {unknown} */ number) => callerKey(number, "test-secret");

const smallLimits = () => ({
  maxCallSeconds: 180,
  maxModelRequestsPerCall: 40,
  closingLeadSeconds: 15,
  maxConcurrentCalls: 2,
  maxCallsPerCallerPerDay: 2,
  maxCallMinutesPerDay: 1000,
  totalCallMinutesBudget: 1000,
});

/** @param {import("node:test").TestContext} t */
async function tempSettings(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "limits-store-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return { databaseUrl: "", authToken: "", dataDir };
}

test("counters survive a simulated restart", async (t) => {
  captureLogs(t);
  const settings = await tempSettings(t);
  const clock = { time: Date.UTC(2027, 0, 10, 12, 0, 0) };
  const options = () => ({ limits: smallLimits(), now: () => clock.time, teamNumbers: [], callerKey: key });

  const first = await createCounterStore(settings, { now: () => clock.time });
  const limits = createLimits({ ...options(), store: first });
  assert.equal(limits.admit({ callSid: "CA1", from: NUMBER }).action, "allow");
  limits.connect("CA1");
  clock.time += 150_000;
  limits.end("CA1", undefined, { outcome: "resolved", turns: 3 }); // three started minutes
  assert.equal(limits.admit({ callSid: "CA2", from: NUMBER }).action, "allow");
  limits.end("CA2", 1);
  await first.close?.();

  // A new process: new store, new limits, same database.
  const second = await createCounterStore(settings, { now: () => clock.time });
  assert.equal(second.get("minutes:total"), 4);
  assert.equal(second.get("minutes:2027-01-10"), 4);
  assert.equal(second.get(`calls:2027-01-10:${key(NUMBER)}`), 2);
  const again = createLimits({ ...options(), store: second });
  // The caller already made two calls today, so the per-caller limit holds across the restart.
  assert.equal(again.admit({ callSid: "CA3", from: NUMBER }).action, "say");
  await second.close?.();
});

test("only hashed caller keys are stored, never a number", async (t) => {
  captureLogs(t);
  const settings = await tempSettings(t);
  const db = openDb(settings);
  t.after(() => db.close());
  const store = createPersistentStore(db);
  await store.init();
  store.add(`calls:2027-01-10:${NUMBER}`, 1); // a raw number is not a counter name
  store.add(`calls:2027-01-10:${key(NUMBER)}`, 1);
  store.add("minutes:total", 2);
  await store.flush();
  const { rows } = await db.execute("SELECT name FROM limit_counters ORDER BY name");
  assert.deepEqual(
    rows.map((row) => row.name),
    [`calls:2027-01-10:${key(NUMBER)}`, "minutes:total"],
  );
  assert.equal(JSON.stringify(rows).includes("5555550160"), false);
});

test("daily counters older than seven days are deleted at startup, the total stays", async (t) => {
  captureLogs(t);
  const settings = await tempSettings(t);
  const clock = { time: Date.UTC(2027, 0, 10, 12, 0, 0) };
  const first = await createCounterStore(settings, { now: () => clock.time });
  first.add("minutes:2027-01-01", 5);
  first.add("minutes:2027-01-09", 6);
  first.add("minutes:total", 11);
  await first.close?.();
  assert.equal(RETENTION_DAYS, 7);
  const second = await createCounterStore(settings, { now: () => clock.time });
  assert.equal(second.get("minutes:2027-01-01"), 0);
  assert.equal(second.get("minutes:2027-01-09"), 6);
  assert.equal(second.get("minutes:total"), 11);
  await second.close?.();
});

test("a failing database never breaks the limit check, and the counts catch up later", async (t) => {
  const logged = captureLogs(t);
  /** @type {import("../src/memory/db.js").Db & { down: boolean, rows: Map<string, number> }} */
  const db = {
    down: true,
    rows: new Map(),
    async execute(sql, args = []) {
      if (this.down) throw Object.assign(new Error("secret message"), { code: "SERVER_ERROR" });
      if (sql.startsWith("SELECT")) return /** @type {any} */ ({ rows: [...this.rows].map(([name, value]) => ({ name, value })) });
      void args;
      return /** @type {any} */ ({ rows: [] });
    },
    async batch(statements) {
      if (this.down) throw new Error("secret message");
      for (const { sql, args } of /** @type {any[]} */ (statements)) {
        // `ON CONFLICT ... SET value = excluded.value`: the store writes absolute values.
        assert.match(sql, /SET value = excluded\.value/);
        this.rows.set(args[0], args[1]);
      }
      return [];
    },
    async close() {},
  };
  const store = createPersistentStore(db);
  await store.init(); // fails, does not throw
  const clock = { time: Date.UTC(2027, 0, 10, 12, 0, 0) };
  const limits = createLimits({ limits: smallLimits(), store, now: () => clock.time, teamNumbers: [], callerKey: key });

  assert.equal(limits.admit({ callSid: "CA1", from: NUMBER }).action, "allow");
  limits.end("CA1", 3);
  assert.equal(store.get("minutes:total"), 3, "counting goes on in memory");
  assert.equal(limits.admit({ callSid: "CA2", from: NUMBER }).action, "allow");
  limits.end("CA2", 1);
  await store.flush();

  const errors = parseLogs(logged).filter((line) => line.event === "error");
  assert.equal(errors.length, 1, "one error line per failing stretch");
  assert.equal(errors[0].where, "limits_store");
  assert.equal(JSON.stringify(logged).includes("secret message"), false);

  // The database comes back: the load and the missed writes are merged, nothing is lost or counted twice.
  db.rows.set("minutes:total", 10);
  db.down = false;
  await store.flush();
  assert.equal(store.get("minutes:total"), 14);
  assert.equal(db.rows.get("minutes:total"), 14);

  // A write that timed out here but still committed is sent again: absolute values make that harmless.
  db.rows.set("minutes:total", 15);
  store.add("minutes:total", 1);
  await store.flush();
  store.add("minutes:total", 0);
  await store.flush();
  assert.equal(db.rows.get("minutes:total"), 15);
});

test("old daily counters are also deleted while the process keeps running", async (t) => {
  captureLogs(t);
  const settings = await tempSettings(t);
  const clock = { time: Date.UTC(2027, 0, 10, 12, 0, 0) };
  const store = createPersistentStore(openDb(settings), { now: () => clock.time });
  await store.init();
  store.add("minutes:2027-01-10", 5);
  store.add("minutes:total", 5);
  await store.flush();
  clock.time += 9 * 24 * 60 * 60 * 1000;
  store.add("minutes:2027-01-19", 1);
  await store.flush();
  assert.equal(store.get("minutes:2027-01-10"), 0, "dropped from the copy");
  assert.equal(store.get("minutes:total"), 5);
  await store.close();
  const again = await createCounterStore(settings, { now: () => clock.time });
  assert.equal(again.get("minutes:2027-01-10"), 0, "dropped from the database");
  assert.equal(again.get("minutes:2027-01-19"), 1);
  await again.close?.();
});

test("without a database the in-memory store is used and logged once", async (t) => {
  const logged = captureLogs(t);
  const store = await createCounterStore({ databaseUrl: "", authToken: "", dataDir: "" });
  assert.equal(store.add("minutes:total", 2), 2);
  const lines = parseLogs(logged).filter((line) => line.event === "limits_store");
  assert.deepEqual(lines.map((line) => line.store), ["memory"]);
});
