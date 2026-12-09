// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/config.js";
import { formatLoad, runLoad } from "../sim/load.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

test("a small load run: calls at the same time, every reply measured, no errors, no call left running", async (t) => {
  captureLogs(t);
  // More calls than the production default of two concurrent calls allows: the run builds its own limits.
  assert.ok(config.limits.maxConcurrentCalls < 3);
  const result = await runLoad({ calls: 3, rounds: 2 });

  assert.deepEqual(result.errors, []);
  assert.equal(result.replies, 6);
  assert.equal(result.running, 0);
  assert.ok(typeof result.p50 === "number" && typeof result.p95 === "number" && result.p50 <= result.p95);
  assert.ok(result.after.heapUsed > 0 && result.before.rss > 0);
  const report = formatLoad(result);
  assert.match(report, /^Errors: 0$/m);
  assert.match(report, /p50 \d+ ms, p95 \d+ ms/);
  assert.match(report, /Heap used: .* before, .* after/);
});

test("the production limits are not touched by a load run", async (t) => {
  captureLogs(t);
  const before = { ...config.limits };
  await runLoad({ calls: 1, rounds: 1 });
  assert.deepEqual(config.limits, before);
});

test("a failing model counts as an error of the run, so the exit code is 1", async (t) => {
  captureLogs(t);
  const { client } = fakeClaude([{ error: new Error("overloaded") }]);
  const result = await runLoad({ calls: 1, rounds: 1, client });
  assert.deepEqual(result.errors, ["the server logged an error line"]);
  assert.match(formatLoad(result), /^Errors: 1 /m);
});
