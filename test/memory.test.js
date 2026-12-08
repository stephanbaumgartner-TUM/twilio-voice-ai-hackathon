// @ts-check
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createClient } from "@libsql/client";
import { callerKey } from "../src/log.js";
import { createInMemoryStore, createMemoryStore, RETENTION_DAYS } from "../src/memory/store.js";
import { LOCAL_FILE_NAME } from "../src/memory/db.js";
import { captureLogs, parseLogs } from "./capture-logs.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NUMBER = "+15555550150";
const KEY = callerKey(NUMBER, "test-secret");
const OTHER_KEY = callerKey("+15555550151", "test-secret");

/** @returns {import("../src/memory/store.js").Shift} */
const shift = (overrides = {}) => ({
  scenario: "late-delivery",
  outcome: "resolved",
  level: 1,
  startMood: 6,
  endMood: 2,
  signals: { apology: 2, empathy: 1 },
  tip: "listen-first",
  ...overrides,
});

/** A clock the test moves by hand. */
function fakeClock(start = Date.parse("2027-01-10T12:00:00Z")) {
  let time = start;
  return { now: () => time, advance: (/** @type {number} */ ms) => (time += ms) };
}

/**
 * Both implementations, each with a temporary directory where it needs one. `open` makes a store on
 * the same data as the last one, which for the in-memory store is the same store.
 *
 * @param {import("node:test").TestContext} t
 * @param {"libsql" | "memory"} kind
 * @param {() => number} now
 */
async function makeStore(t, kind, now) {
  if (kind === "memory") {
    const store = createInMemoryStore({ now });
    return { store, open: () => store, dir: "" };
  }
  const dir = await mkdtemp(join(tmpdir(), "memory-test-"));
  /** @type {import("../src/memory/store.js").MemoryStore[]} */
  const opened = [];
  const open = () => {
    const store = createMemoryStore({ dataDir: dir }, { now, timeoutMs: 2000 });
    opened.push(store);
    return store;
  };
  t.after(async () => {
    await Promise.all(opened.map((store) => store.close()));
    await rm(dir, { recursive: true, force: true });
  });
  return { store: open(), open, dir };
}

for (const kind of /** @type {const} */ (["libsql", "memory"])) {
  test(`${kind}: a recorded shift can be read back`, async (t) => {
    captureLogs(t);
    const clock = fakeClock();
    const { store } = await makeStore(t, kind, clock.now);
    await store.init();
    assert.equal(await store.getCaller(KEY), null, "unknown caller");
    assert.equal(await store.recordShift(KEY, shift()), true);
    clock.advance(1000);
    assert.equal(await store.recordShift(KEY, shift({ level: 3, outcome: "walked_out", tip: undefined, signals: {} })), true);
    const memory = await store.getCaller(KEY);
    assert.ok(memory);
    assert.equal(memory.shifts, 2);
    assert.equal(memory.maxLevel, 3);
    assert.equal(memory.lastTip, "listen-first", "the last tip that was given");
    assert.deepEqual(
      memory.recent.map((s) => [s.level, s.outcome]),
      [
        [3, "walked_out"],
        [1, "resolved"],
      ],
      "newest first",
    );
    assert.deepEqual(memory.recent[1].signals, { apology: 2, empathy: 1 });
    assert.equal(memory.recent[1].at, Date.parse("2027-01-10T12:00:00Z"));
  });

  test(`${kind}: forgetCaller deletes that caller and leaves others alone`, async (t) => {
    captureLogs(t);
    const { store } = await makeStore(t, kind, Date.now);
    await store.init();
    await store.recordShift(KEY, shift());
    await store.recordShift(OTHER_KEY, shift({ level: 2 }));
    assert.equal(await store.forgetCaller(KEY), true);
    assert.equal(await store.getCaller(KEY), null);
    assert.equal((await store.getCaller(OTHER_KEY))?.maxLevel, 2);
    await store.recordShift(KEY, shift());
    assert.equal((await store.getCaller(KEY))?.shifts, 1, "starts again from zero");
  });

  test(`${kind}: a caller without a number (key "anonymous") gets no memory`, async (t) => {
    const logged = captureLogs(t);
    const { store } = await makeStore(t, kind, Date.now);
    await store.init();
    const anonymous = callerKey(undefined);
    assert.equal(anonymous, "anonymous");
    assert.equal(await store.recordShift(anonymous, shift()), false);
    assert.equal(await store.getCaller(anonymous), null);
    // A phone number is not a key either.
    assert.equal(await store.recordShift(NUMBER, shift()), false);
    assert.equal(await store.getCaller(NUMBER), null);
    assert.equal(await store.recordShift("", shift()), false);
    assert.equal(parseLogs(logged).filter((line) => line.level === "error").length, 0);
    assert.ok(!logged.join("\n").includes(NUMBER.slice(1)));
  });

  test(`${kind}: invalid shift data is rejected and nothing is written`, async (t) => {
    const logged = captureLogs(t);
    const { store } = await makeStore(t, kind, Date.now);
    await store.init();
    const bad = [
      shift({ outcome: "ghosted" }),
      shift({ scenario: "I am so angry about my parcel" }),
      shift({ scenario: "a".repeat(500) }),
      shift({ tip: "Remember to say sorry, then fix it." }),
      shift({ tip: "x".repeat(41) }),
      shift({ startMood: 11 }),
      shift({ endMood: Number.NaN }),
      shift({ level: 0 }),
      shift({ level: 1.5 }),
      shift({ signals: { "my phone is 0151 123": 1 } }),
      shift({ signals: { apology: "lots" } }),
      shift({ signals: { apology: -1 } }),
      shift({ transcript: "hello, my name is" }),
      shift({ outcome: undefined }),
      shift({ scenario: "15555550150" }),
      shift({ tip: "0151234567" }),
      shift({ signals: new Map([["apology", 1]]) }),
      shift({ signals: [1, 2] }),
      new (class Shift {})(),
      // Reading it throws: recordShift must still answer false instead of passing the error on.
      Object.defineProperty(shift(), "level", {
        enumerable: true,
        get() {
          throw new Error("a getter that throws");
        },
      }),
      null,
      "text",
    ];
    for (const value of bad) {
      assert.equal(await store.recordShift(KEY, /** @type {any} */ (value)), false);
    }
    assert.equal(await store.getCaller(KEY), null, "nothing was stored");
    assert.ok(!logged.join("\n").includes("angry"), "rejected content is not logged");
  });

  test(`${kind}: shifts older than ${RETENTION_DAYS} days are gone`, async (t) => {
    captureLogs(t);
    const clock = fakeClock();
    const { store } = await makeStore(t, kind, clock.now);
    await store.init();
    await store.recordShift(KEY, shift());
    clock.advance(30 * DAY_MS);
    await store.recordShift(OTHER_KEY, shift());
    clock.advance((RETENTION_DAYS - 29) * DAY_MS);
    assert.equal(await store.getCaller(KEY), null, "91 days old");
    assert.ok(await store.getCaller(OTHER_KEY), "61 days old");
  });
}

test("in memory: one warning at startup says memory is lost on restart", async (t) => {
  const logged = captureLogs(t);
  const store = createMemoryStore({ databaseUrl: "", authToken: "", dataDir: "" });
  await store.init();
  // The server repeats init once a day; the warning belongs to the start only.
  await store.init();
  const warnings = parseLogs(logged).filter((line) => line.event === "config_warning");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, "warn");
  assert.match(warnings[0].reason, /lost on restart/);
});

test("libsql: after a restart the shifts recorded before are still there", async (t) => {
  captureLogs(t);
  const { store, open } = await makeStore(t, "libsql", Date.now);
  await store.init();
  await store.recordShift(KEY, shift());
  await store.recordShift(KEY, shift({ level: 2 }));
  await store.close();
  const restarted = open();
  await restarted.init();
  const memory = await restarted.getCaller(KEY);
  assert.equal(memory?.shifts, 2);
  assert.equal(memory?.maxLevel, 2);
  assert.equal(memory?.lastTip, "listen-first");
});

test("libsql: the database holds neither the phone number nor anything but the key", async (t) => {
  captureLogs(t);
  const { store, dir } = await makeStore(t, "libsql", Date.now);
  await store.init();
  await store.recordShift(KEY, shift());
  await store.recordShift(KEY, shift({ outcome: "timeout" }));
  await store.close();
  const files = await readdir(dir);
  assert.ok(files.includes(LOCAL_FILE_NAME));
  let seen = "";
  for (const file of files) seen += (await readFile(join(dir, file))).toString("latin1");
  assert.ok(seen.includes(KEY), "the key is in the file, so the search can find things");
  assert.ok(!seen.includes(NUMBER), "no number with +");
  assert.ok(!seen.includes(NUMBER.slice(1)), "no number without +");
});

/** Reads a table of the local file with a separate client. @param {string} dir @param {string} sql */
async function rawRows(dir, sql) {
  const client = createClient({ url: pathToFileURL(join(dir, LOCAL_FILE_NAME)).href });
  try {
    return (await client.execute(sql)).rows;
  } finally {
    client.close();
  }
}

test("libsql: forgetCaller deletes every row of the caller", async (t) => {
  captureLogs(t);
  const { store, dir } = await makeStore(t, "libsql", Date.now);
  await store.init();
  await store.recordShift(KEY, shift());
  await store.recordShift(KEY, shift());
  await store.recordShift(OTHER_KEY, shift());
  await store.forgetCaller(KEY);
  assert.deepEqual(await rawRows(dir, `SELECT key FROM shifts WHERE key = '${KEY}'`), []);
  assert.deepEqual(await rawRows(dir, `SELECT key FROM callers WHERE key = '${KEY}'`), []);
  assert.equal((await rawRows(dir, `SELECT key FROM shifts WHERE key = '${OTHER_KEY}'`)).length, 1);
});

test("libsql: init deletes data older than 90 days from the file and keeps newer data", async (t) => {
  captureLogs(t);
  const clock = fakeClock();
  const { store, open, dir } = await makeStore(t, "libsql", clock.now);
  await store.init();
  await store.recordShift(KEY, shift());
  clock.advance(40 * DAY_MS);
  await store.recordShift(OTHER_KEY, shift());
  await store.close();
  clock.advance(60 * DAY_MS); // KEY is 100 days old, OTHER_KEY 60
  const restarted = open();
  await restarted.init();
  const keys = (await rawRows(dir, "SELECT key FROM callers")).map((row) => row.key);
  assert.deepEqual(keys, [OTHER_KEY]);
  assert.deepEqual((await rawRows(dir, "SELECT key FROM shifts")).map((row) => row.key), [OTHER_KEY]);
});

test("libsql: only the latest shifts of a caller are kept", async (t) => {
  captureLogs(t);
  const { store, dir } = await makeStore(t, "libsql", Date.now);
  await store.init();
  for (let i = 0; i < 25; i += 1) await store.recordShift(KEY, shift({ level: 1 + (i % 5) }));
  assert.equal((await rawRows(dir, "SELECT id FROM shifts")).length, 20);
  assert.equal((await store.getCaller(KEY))?.shifts, 25);
});

/** A libSQL client whose calls follow `behaviour`. */
const fakeClient = (/** @type {() => Promise<unknown>} */ behaviour) =>
  /** @type {any} */ ({ execute: behaviour, batch: behaviour, close() {} });

const REMOTE = { databaseUrl: "libsql://name-org.turso.io", authToken: "token-value-123", dataDir: "" };

/** @param {import("node:test").TestContext} t @param {() => Promise<unknown>} behaviour */
function brokenStore(t, behaviour) {
  const logged = captureLogs(t);
  const store = createMemoryStore(REMOTE, {
    timeoutMs: 50,
    dbOptions: { timeoutMs: 50, createClient: () => fakeClient(behaviour) },
  });
  return { store, logged };
}

for (const [name, behaviour] of /** @type {const} */ ([
  ["hangs", () => new Promise(() => {})],
  [
    "rejects",
    () => Promise.reject(Object.assign(new Error(`failed for ${KEY} with level 7 and tip listen-first`), { code: "SERVER_ERROR" })),
  ],
])) {
  test(`a database that ${name}: reads give null, writes resolve, one error line each, no content`, async (t) => {
    const { store, logged } = brokenStore(t, behaviour);
    const started = performance.now();
    await store.init();
    assert.equal(await store.getCaller(KEY), null);
    assert.equal(await store.recordShift(KEY, shift()), false);
    assert.equal(await store.forgetCaller(KEY), false);
    await store.close();
    assert.ok(performance.now() - started < 1500, "three operations of at most 50 ms each, plus slack");

    const lines = parseLogs(logged);
    const errors = lines.filter((line) => line.event === "error");
    assert.deepEqual(
      errors.map((line) => [line.where, line.action]),
      [
        ["memory", "init"],
        ["memory", "get_caller"],
        ["memory", "record_shift"],
        ["memory", "forget_caller"],
      ],
      "exactly one error line per failed operation",
    );
    const text = logged.join("\n");
    for (const secret of [KEY, "level 7", "listen-first", REMOTE.authToken, "turso.io"]) {
      assert.ok(!text.includes(secret), `the log leaks ${secret}`);
    }
    if (name === "hangs") assert.match(errors[1].error, /DbTimeoutError/);
  });
}

test("a hanging database is waited for at most the time limit", async (t) => {
  const { store } = brokenStore(t, () => new Promise(() => {}));
  const started = performance.now();
  assert.equal(await store.getCaller(KEY), null);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 40 && elapsed < 600, `took ${elapsed} ms`);
});

test("a client that cannot even be created does not throw either", async (t) => {
  const logged = captureLogs(t);
  const store = createMemoryStore(REMOTE, {
    timeoutMs: 50,
    dbOptions: {
      timeoutMs: 50,
      createClient: () => {
        throw new Error(`bad url ${REMOTE.databaseUrl}`);
      },
    },
  });
  await store.init();
  assert.equal(await store.getCaller(KEY), null);
  assert.equal(logged.filter((line) => line.includes('"event":"error"')).length, 2);
  assert.ok(!logged.join("\n").includes("turso.io"));
});

test("libsql: when init fails, the next operation creates the tables, so memory is not off until a restart", async (t) => {
  const logged = captureLogs(t);
  const dir = await mkdtemp(join(tmpdir(), "memory-test-"));
  let failures = 1;
  const store = createMemoryStore(
    { dataDir: dir },
    {
      timeoutMs: 2000,
      dbOptions: {
        timeoutMs: 2000,
        // A real database file whose first batch fails, as a database does that is not reachable at startup.
        createClient: (config) => {
          const client = createClient(config);
          return /** @type {any} */ ({
            batch: (/** @type {any} */ statements, /** @type {any} */ mode) =>
              failures-- > 0 ? Promise.reject(new Error("not reachable")) : client.batch(statements, mode),
            close: () => client.close(),
          });
        },
      },
    },
  );
  t.after(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await store.init();
  assert.equal(await store.recordShift(KEY, shift()), true, "the tables were created on demand");
  assert.equal((await store.getCaller(KEY))?.shifts, 1);
  const errors = parseLogs(logged).filter((line) => line.event === "error");
  assert.deepEqual(errors.map((line) => line.action), ["init"]);
});

test("in memory: the daily init drops callers whose shifts are older than 90 days", async () => {
  const clock = fakeClock();
  const store = createInMemoryStore({ now: clock.now });
  await store.recordShift(KEY, shift());
  clock.advance((RETENTION_DAYS - 1) * DAY_MS);
  await store.recordShift(OTHER_KEY, shift({ level: 3 }));
  clock.advance(2 * DAY_MS);
  await store.init();
  // Back in time, the first caller would be visible again if init had only hidden the old shift.
  clock.advance(-5 * DAY_MS);
  assert.equal(await store.getCaller(KEY), null);
  assert.equal((await store.getCaller(OTHER_KEY))?.maxLevel, 3);
});

test("libsql: a database that could not be opened is tried again, and close never throws", async (t) => {
  const logged = captureLogs(t);
  const dir = await mkdtemp(join(tmpdir(), "memory-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let failures = 1;
  /** @type {import("@libsql/client").Client[]} */
  const clients = [];
  const store = createMemoryStore(
    { dataDir: dir },
    {
      timeoutMs: 2000,
      dbOptions: {
        timeoutMs: 2000,
        createClient: (config) => {
          if (failures-- > 0) throw new Error("cannot open");
          const client = createClient(config);
          clients.push(client);
          // Closing fails too: shutdown must not notice.
          return /** @type {any} */ ({
            batch: (/** @type {any} */ statements, /** @type {any} */ mode) => client.batch(statements, mode),
            close() {
              throw new Error("cannot close");
            },
          });
        },
      },
    },
  );
  t.after(() => clients.forEach((client) => client.close()));

  assert.equal(await store.recordShift(KEY, shift()), false, "the open failed");
  assert.equal(await store.recordShift(KEY, shift()), true, "the second call opened the database");
  assert.equal((await store.getCaller(KEY))?.shifts, 1);
  await store.close();
  assert.equal(parseLogs(logged).filter((line) => line.event === "error").length, 1);
});

test("libsql: a clock that steps back does not hide a caller", async (t) => {
  const clock = fakeClock();
  const { store } = await makeStore(t, "libsql", clock.now);
  await store.init();
  await store.recordShift(KEY, shift());
  clock.advance(-2 * DAY_MS);
  await store.recordShift(KEY, shift());
  clock.advance(RETENTION_DAYS * DAY_MS);
  // The first shift is 88 days old now, the second one 90: the caller is still known.
  assert.equal((await store.getCaller(KEY))?.shifts, 2);
});
