// @ts-check
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildApp } from "../src/app.js";
import { DEFAULT_MAX_TURNS } from "../src/call/mood.js";
import { config } from "../src/config.js";
import { createLimits } from "../src/limits.js";
import { setLogDestination } from "../src/log.js";
import { scriptedModel } from "./fake-model.js";
import { SimulatedCall } from "./simulated-call.js";
import { summarizeLatency } from "./stats.js";

// A load test with no API key and no Twilio: several simulated calls at the same time against a local server
// that runs the real relay, session, limits and conversation code on the canned stand-in for the model.
// It shows what the server itself costs (time and memory per reply), not what a model provider adds.

const MB = 1024 * 1024;

/**
 * @typedef {object} LoadResult
 * @property {number} calls
 * @property {number} rounds
 * @property {number} replies Replies received, one per round and call.
 * @property {string[]} errors What went wrong, as short sentences. Never anything that was said.
 * @property {number | null} p50 Milliseconds from the caller's utterance to the first token.
 * @property {number | null} p95
 * @property {{ heapUsed: number, rss: number }} before Bytes.
 * @property {{ heapUsed: number, rss: number }} after Bytes, after the calls ended.
 * @property {number} running Calls the limits still count as running at the end. Anything but 0 is a leak.
 */

/**
 * Plays `calls` simulated calls at once, each with `rounds` turns, and ends them.
 *
 * @param {object} [options]
 * @param {number} [options.calls]
 * @param {number} [options.rounds]
 * @param {import("../src/llm/types.js").ModelClient} [options.client] Default: the canned model.
 * @returns {Promise<LoadResult>}
 */
export async function runLoad({ calls = 10, rounds = 8, client = /** @type {any} */ (scriptedModel()) } = {}) {
  /** @type {string[]} */
  const errors = [];
  // Log lines go to this counter, so ten calls do not flood the terminal. An `error` line is a failure of the run.
  setLogDestination({
    write(chunk) {
      for (const line of String(chunk).split("\n")) {
        if (line.includes('"level":"error"')) errors.push("the server logged an error line");
      }
    },
  });
  // The production defaults allow two calls at a time; this run asks for more and must not change them.
  const limits = createLimits({
    limits: {
      ...config.limits,
      maxConcurrentCalls: calls,
      maxCallsPerCallerPerDay: calls * 2,
      maxCallMinutesPerDay: calls * 100,
      totalCallMinutesBudget: 0,
    },
  });
  // No silence timer and no wait for playback: the run measures the server, not the pauses of a phone call.
  const app = buildApp({ client, limits, session: { silenceMs: 0, closingDelayMs: () => 0 } });
  /** @type {(number | null)[]} */
  const latencies = [];
  const before = memory();
  try {
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    await Promise.all(
      Array.from({ length: calls }, async (_, index) => {
        // Fictional numbers of the form +1555555 01xx.
        const call = new SimulatedCall({ baseUrl, from: `+15555550${100 + index}` });
        try {
          const setup = await call.setup();
          if (!setup.relay) throw new Error("the TwiML did not connect the call to ConversationRelay");
          await call.nextUnprompted(); // the customer's opening line
          for (let round = 0; round < rounds; round++) {
            const reply = await call.say(`This is turn ${round + 1}.`);
            latencies.push(reply.timeToFirstTokenMs);
            if (reply.timeToFirstTokenMs === null) errors.push("a reply without text");
          }
          if (rounds >= DEFAULT_MAX_TURNS) {
            // The shift times out after its last customer turn: her last line, the debrief, `end`.
            await Promise.race([
              call.closed,
              new Promise((_, reject) => setTimeout(() => reject(new Error("the call did not end after its last round")), 10_000).unref()),
            ]);
            if (call.ended?.by !== "server") errors.push(`a call ended by "${call.ended?.by}" instead of by the server's end message`);
          }
        } catch (error) {
          errors.push(error instanceof Error ? error.message : "unknown failure");
        } finally {
          await call.hangup().catch(() => {});
          errors.push(...call.protocolErrors.map((problem) => `protocol: ${problem}`));
        }
      }),
    );
    // The server sees the sockets close a moment after the clients do.
    for (let waited = 0; limits.running > 0 && waited < 2000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    await app.close();
    setLogDestination();
  }
  if (limits.running > 0) errors.push(`${limits.running} calls are still counted as running`);
  const { p50, p95 } = summarizeLatency(latencies);
  return { calls, rounds, replies: latencies.length, errors, p50, p95, before, after: memory(), running: limits.running };
}

/** Heap and resident memory right now, after a garbage collection when `node --expose-gc` allows one. */
function memory() {
  globalThis.gc?.();
  const { heapUsed, rss } = process.memoryUsage();
  return { heapUsed, rss };
}

/** @param {LoadResult} result */
export function formatLoad({ calls, rounds, replies, errors, p50, p95, before, after }) {
  const ms = (/** @type {number | null} */ value) => (value === null ? "n/a" : `${value} ms`);
  const mb = (/** @type {number} */ bytes) => `${(bytes / MB).toFixed(1)} MB`;
  return [
    `Calls at the same time: ${calls}, rounds each: ${rounds}, replies: ${replies}`,
    `Errors: ${errors.length}${errors.length > 0 ? ` (${[...new Set(errors)].join("; ")})` : ""}`,
    `Reply latency (utterance to first token): p50 ${ms(p50)}, p95 ${ms(p95)}`,
    `Heap used: ${mb(before.heapUsed)} before, ${mb(after.heapUsed)} after`,
    `RSS: ${mb(before.rss)} before, ${mb(after.rss)} after`,
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { calls: { type: "string", default: "10" }, rounds: { type: "string", default: "8" } } });
  const calls = Number(values.calls);
  const rounds = Number(values.rounds);
  if (!Number.isInteger(calls) || calls < 1 || !Number.isInteger(rounds) || rounds < 1) {
    console.error("Usage: npm run load -- [--calls <n>] [--rounds <n>]  (whole numbers, at least one)");
    process.exit(1);
  }
  const result = await runLoad({ calls, rounds });
  console.log(formatLoad(result));
  // Exit explicitly so that a lingering socket cannot hang the run.
  process.exit(result.errors.length > 0 ? 1 : 0);
}
