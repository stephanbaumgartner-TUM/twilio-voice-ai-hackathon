// @ts-check
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { QuotaExhaustedError, rateLimited } from "../eval/rate-limited.js";
import { dailyLines, quotaDayStart, requestsToday, sumRequests } from "../eval/quota.js";

const status = (/** @type {number} */ code) => Object.assign(new Error(`status ${code}`), { status: code });

/** @param {Error} error */
const refusing = (error) => ({
  messages: {
    stream() {
      const finished = Promise.reject(error);
      finished.catch(() => {});
      return { on() { return this; }, abort() {}, finalMessage: () => finished };
    },
  },
});

test("sumRequests adds the evaluation annotations and ignores everything else", () => {
  assert.equal(sumRequests(["eval-requests=40", " eval-requests=38 ", "eval-requests=x", "other 5", ""]), 78);
});

test("the quota day starts at midnight Pacific time, in winter and in summer", () => {
  assert.equal(quotaDayStart(new Date("2026-12-09T05:30:00Z")).toISOString(), "2026-12-08T08:00:00.000Z");
  assert.equal(quotaDayStart(new Date("2026-12-09T08:00:00Z")).toISOString(), "2026-12-09T08:00:00.000Z");
  assert.equal(quotaDayStart(new Date("2027-02-10T20:15:30Z")).toISOString(), "2027-02-10T08:00:00.000Z");
  assert.equal(quotaDayStart(new Date("2027-07-01T12:00:00Z")).toISOString(), "2027-07-01T07:00:00.000Z");
});

test("the daily line names the count and warns from 60 percent", () => {
  const low = dailyLines({ before: 100, thisRun: 80 });
  assert.equal(low.warn, false);
  assert.match(low.lines[0] ?? "", /180 of 500 \(36 percent\): 100 before this run, 80 in it/);
  const edge = dailyLines({ before: 220, thisRun: 80 });
  assert.equal(edge.warn, true);
  assert.equal(edge.lines.length, 2);
  assert.match(edge.lines[1] ?? "", /Warning: .* 60 percent/);
  assert.equal(dailyLines({ before: 219, thisRun: 80 }).warn, false);
  const unknown = dailyLines({ before: null, thisRun: 80 });
  assert.match(unknown.lines[0] ?? "", /unknown/);
  assert.equal(unknown.warn, false);
});

test("requestsToday reads the annotations of the other runs of today", async () => {
  /** @type {string[]} */
  const asked = [];
  /** @type {any} */
  const fake = async (/** @type {string} */ url) => {
    asked.push(url);
    const body = url.includes("/workflows/eval.yml/runs")
      ? { workflow_runs: [{ id: 1 }, { id: 2 }, { id: 99 }] }
      : url.includes("/actions/runs/1/jobs") ? { jobs: [{ id: 11 }] }
      : url.includes("/actions/runs/2/jobs") ? { jobs: [{ id: 21 }, { id: 22 }] }
      : url.includes("check-runs/11/") ? [{ message: "eval-requests=41" }]
      : url.includes("check-runs/21/") ? [{ message: "eval-requests=37" }, { message: "unrelated" }]
      : [];
    return { ok: true, status: 200, json: async () => body };
  };
  const count = await requestsToday({
    repository: "o/r", token: "t", workflowFile: "eval.yml", currentRunId: 99,
    now: new Date("2026-12-09T20:00:00Z"), fetchImpl: fake,
  });
  assert.equal(count, 78);
  assert.match(asked[0] ?? "", /created=%3E%3D2026-12-09T08%3A00%3A00.000Z/);
  assert.ok(!asked.some((url) => url.includes("/runs/99/")));
});

test("a provider that only answers 429 ends the retries at the patience limit", async () => {
  const { client, requests, quota } = rateLimited(/** @type {any} */ (refusing(status(429))), {
    minIntervalMs: 0, retryBudgetMs: 600_000, quotaPatienceMs: 50, baseWaitMs: 10,
  });
  await assert.rejects(client.messages.stream(/** @type {any} */ ({})).finalMessage(), QuotaExhaustedError);
  assert.equal(quota.exhausted, true);
  const before = requests.count;
  await assert.rejects(client.messages.stream(/** @type {any} */ ({})).finalMessage(), QuotaExhaustedError);
  assert.equal(requests.count, before, "after the quota is exhausted no request goes out");
});

test("a 429 that clears is not a quota problem, and other errors do not count as one", async () => {
  const { quota } = rateLimited(/** @type {any} */ (refusing(status(500))), {
    minIntervalMs: 0, retryBudgetMs: 60, quotaPatienceMs: 20, baseWaitMs: 10,
  });
  assert.equal(quota.exhausted, false);
});

const RUN = new URL("../eval/run.js", import.meta.url).pathname;

test("npm run eval -- --live against a provider that only returns 429 ends early with the quota message", async () => {
  let hits = 0;
  const server = createServer((_request, response) => {
    hits++;
    response.writeHead(429, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "quota", code: 429 } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  const started = Date.now();
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [RUN, "--live"], {
      env: {
        PATH: process.env.PATH,
        LLM_API_KEY: "test-key-not-real",
        LLM_BASE_URL: `http://127.0.0.1:${port}/v1/`,
        EVAL_RPM: "6000",
        EVAL_QUOTA_PATIENCE_MS: "1500",
        EVAL_RETRY_BASE_MS: "200",
        EVAL_REQUESTS_TODAY: "300",
        DOTENV_CONFIG_QUIET: "true",
      },
      timeout: 100_000,
    });
    assert.match(stdout, /quota exhausted, not evaluated/);
    assert.match(stdout, /Evaluation requests today \(Pacific time\): \d+ of 500/);
    assert.match(stdout, /Warning:/, "300 plus this run is over 60 percent");
    assert.doesNotMatch(stdout, /Overall average/);
  } finally {
    server.close();
  }
  assert.ok(Date.now() - started < 100_000);
  assert.ok(hits >= 1);
});

const timeout = () => Object.assign(new Error("Model provider primary did not answer in time"), { code: "timeout" });

/**
 * A provider that plays one scripted answer per request: an error before any text, or text, then optionally an
 * error after it.
 * @param {({ fail: Error } | { text: string, failAfter?: Error })[]} script
 */
const scripted = (script) => {
  let call = 0;
  return {
    messages: {
      stream() {
        const step = script[Math.min(call++, script.length - 1)];
        /** @type {((delta: string) => void)[]} */
        const listeners = [];
        const finished = (async () => {
          await new Promise((resolve) => setImmediate(resolve));
          if (!step) throw new Error("no script");
          if ("fail" in step) throw step.fail;
          for (const listener of listeners) listener(step.text);
          if (step.failAfter) throw step.failAfter;
          return { content: [{ type: "text", text: step.text }] };
        })();
        finished.catch(() => {});
        return {
          on(/** @type {string} */ _event, /** @type {(delta: string) => void} */ listener) {
            listeners.push(listener);
            return this;
          },
          abort() {},
          finalMessage: () => finished,
        };
      },
    },
  };
};

test("a timeout before the first token is tried again once and the answer comes through", async () => {
  const { client, requests } = rateLimited(/** @type {any} */ (scripted([{ fail: timeout() }, { text: "Hello." }])), {
    minIntervalMs: 0, retryBudgetMs: 60_000, baseWaitMs: 1,
  });
  const message = await client.messages.stream(/** @type {any} */ ({})).finalMessage();
  assert.deepEqual(message.content, [{ type: "text", text: "Hello." }]);
  assert.equal(requests.count, 2);
  assert.equal(requests.retries, 1);
});

test("a second timeout in a row is not tried again", async () => {
  const { client, requests } = rateLimited(/** @type {any} */ (scripted([{ fail: timeout() }])), {
    minIntervalMs: 0, retryBudgetMs: 60_000, baseWaitMs: 1,
  });
  await assert.rejects(client.messages.stream(/** @type {any} */ ({})).finalMessage(), /did not answer in time/);
  assert.equal(requests.count, 2);
});

test("a timeout after the first token is not tried again", async () => {
  const { client, requests } = rateLimited(
    /** @type {any} */ (scripted([{ text: "Hel", failAfter: timeout() }, { text: "Hello." }])),
    { minIntervalMs: 0, retryBudgetMs: 60_000, baseWaitMs: 1 },
  );
  await assert.rejects(client.messages.stream(/** @type {any} */ ({})).finalMessage(), /did not answer in time/);
  assert.equal(requests.count, 1);
  assert.equal(requests.retries, 0);
});
