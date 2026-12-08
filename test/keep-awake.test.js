// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { startKeepAwake } from "../src/keep-awake.js";

const HOUR = 60 * 60 * 1000;

/** A clock and timers that only move when the test says so. */
function harness({ seconds = 300, host = "voice.example.com", respond = async () => new Response("ok") } = {}) {
  let time = 0;
  /** @type {{ callback: () => void, ms: number, cleared: boolean, unref: boolean } | null} */
  let timer = null;
  /** @type {{ url: unknown, init: RequestInit | undefined }[]} */
  const requests = [];
  /** @type {{ event: string, fields?: Record<string, unknown>, level?: string }[]} */
  const lines = [];
  /** @type {() => Promise<Response>} */
  let behave = respond;
  const keepAwake = startKeepAwake({
    seconds,
    host,
    fetch: /** @type {typeof fetch} */ (
      async (url, init) => {
        requests.push({ url, init });
        return behave();
      }
    ),
    setInterval: (callback, ms) => {
      const handle = { callback, ms, cleared: false, unref: false };
      handle.unref = false;
      timer = handle;
      return { unref: () => void (handle.unref = true), handle };
    },
    clearInterval: () => {
      if (timer) timer.cleared = true;
    },
    now: () => time,
    log: (event, fields, level) => void lines.push({ event, fields, level }),
  });
  return {
    keepAwake,
    requests,
    lines,
    getTimer: () => timer,
    setBehave: (/** @type {() => Promise<Response>} */ next) => void (behave = next),
    advance: (/** @type {number} */ ms) => void (time += ms),
    /** One interval tick, then lets the request finish. */
    async tick() {
      if (timer && !timer.cleared) timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("seconds 0 starts nothing", async () => {
  const h = harness({ seconds: 0 });
  assert.equal(h.getTimer(), null);
  assert.equal(h.lines.length, 0);
  h.keepAwake.stop();
});

test("without a host nothing runs and one warning is written", async () => {
  const h = harness({ host: "" });
  assert.equal(h.getTimer(), null);
  assert.equal(h.lines.length, 1);
  assert.equal(h.lines[0]?.event, "config_warning");
  assert.equal(h.lines[0]?.level, "warn");
  assert.match(String(h.lines[0]?.fields?.reason), /KEEP_AWAKE_SECONDS/);
  assert.match(String(h.lines[0]?.fields?.reason), /keep-awake is off/);
  h.keepAwake.stop();
});

test("one request per interval to exactly https://<host>/health, without redirects, with a timeout", async () => {
  const h = harness({ seconds: 120 });
  assert.equal(h.getTimer()?.ms, 120_000);
  assert.equal(h.requests.length, 0);
  await h.tick();
  await h.tick();
  assert.equal(h.requests.length, 2);
  for (const request of h.requests) {
    assert.equal(request.url, "https://voice.example.com/health");
    assert.equal(request.init?.redirect, "manual");
    assert.ok(request.init?.signal instanceof AbortSignal);
    assert.equal(request.init?.method, undefined, "a plain GET");
  }
  assert.equal(h.lines.length, 0, "success is not logged");
});

test("the timer does not keep the process alive", () => {
  assert.equal(harness().getTimer()?.unref, true);
});

test("the answer's body is cancelled", async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel: () => void (cancelled = true) });
  const h = harness({ respond: async () => new Response(body) });
  await h.tick();
  assert.equal(cancelled, true);
});

test("nothing is sent after stop()", async () => {
  const h = harness();
  await h.tick();
  h.keepAwake.stop();
  h.keepAwake.stop();
  assert.equal(h.getTimer()?.cleared, true);
  await h.tick();
  const callback = h.getTimer()?.callback;
  callback?.(); // even a tick that was already queued does nothing
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.requests.length, 1);
});

test("a rejecting fetch and a non-200 answer are swallowed", async () => {
  const h = harness();
  h.setBehave(async () => {
    throw new TypeError("fetch failed for https://voice.example.com/health");
  });
  await h.tick();
  h.setBehave(async () => new Response("bad gateway", { status: 502 }));
  await h.tick();
  h.setBehave(async () => new Response("ok"));
  await h.tick();
  assert.equal(h.requests.length, 3, "the timer keeps going");
});

test("failures are logged once an hour with a count, and without the address or the body", async () => {
  const h = harness();
  const error = Object.assign(new TypeError("fetch failed for https://voice.example.com/health"), { cause: { code: "ECONNRESET" } });
  h.setBehave(async () => {
    throw error;
  });
  await h.tick();
  assert.equal(h.lines.length, 1);
  assert.equal(h.lines[0]?.event, "keep_awake_failed");
  assert.equal(h.lines[0]?.level, "warn");
  assert.deepEqual(h.lines[0]?.fields, { where: "keep_awake", error: "TypeError, code ECONNRESET", failures: 1 });

  h.setBehave(async () => new Response("secret body", { status: 502 }));
  for (let i = 0; i < 4; i++) {
    h.advance(10 * 60 * 1000);
    await h.tick();
  }
  assert.equal(h.lines.length, 1, "nothing more inside the hour");

  h.advance(HOUR);
  await h.tick();
  assert.equal(h.lines.length, 2);
  assert.deepEqual(h.lines[1]?.fields, { where: "keep_awake", error: "status 502", failures: 5 });

  h.setBehave(async () => new Response("ok"));
  h.advance(2 * HOUR);
  await h.tick();
  assert.equal(h.lines.length, 2, "a success logs nothing");

  const text = JSON.stringify(h.lines);
  assert.ok(!text.includes("voice.example.com"));
  assert.ok(!text.includes("secret body"));
});
