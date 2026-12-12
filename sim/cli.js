// @ts-check
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { validateScript, wantsFakeSignals } from "./script.js";
import { SimulatedCall } from "./simulated-call.js";
import { summarizeLatency } from "./stats.js";

const USAGE = `Usage: npm run sim -- [--url <baseUrl>] [--fake] [script.json]

  --url <baseUrl>  Server to call (default http://127.0.0.1:8080).
  --fake           Start the app in this process with a canned stand-in for the model. No API key needed.
  script.json      Play a script and print a summary. Without it, you are the caller:
                     any line       what you say
                     /interrupt <heard text>   talk over the reply
                     /dtmf <digit>             press a key
                     /hangup                   end the call`;

/** @type {(number | null)[]} */
const timesToFirstToken = [];
/** How many entries of `call.unprompted` have been printed. */
let unpromptedPrinted = 0;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { url: { type: "string" }, fake: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return console.log(USAGE);
  if (positionals.length > 1) throw new Error(`Expected at most one script, got ${positionals.length}.\n${USAGE}`);
  // Read and check the script before anything is started.
  const loaded = positionals[0] ? loadScript(positionals[0]) : null;
  const script = loaded?.steps ?? null;

  /** @type {(() => Promise<unknown>) | null} */
  let stopServer = null;
  let baseUrl = values.url ?? "http://127.0.0.1:8080";
  if (values.fake) {
    ({ baseUrl, stop: stopServer } = await startFakeServer({ fakeSignals: loaded?.fakeSignals === true }));
    console.log(`Started the app in this process at ${baseUrl} with a canned stand-in for the model.`);
  }

  const call = new SimulatedCall({ baseUrl });
  try {
    const setup = await call.setup();
    if (!setup.relay) {
      const what = setup.verbs.join(", ") || "no verbs";
      console.log(`The server did not connect the call to ConversationRelay (TwiML: ${what}).`);
      if (setup.spoken) console.log(`Twilio would say: ${setup.spoken}`);
      return;
    }
    console.log(`Connected. Twilio would first say: ${setup.welcomeGreeting || "(no welcome greeting)"}`);
    printUnpromptedAsItArrives(call);
    if (script) await playScript(call, script);
    else await talk(call);
    await call.hangup();
    printUnprompted(call);
    printSummary(call);
    // A server that sends what Twilio rejects is broken, even if the call looked fine here.
    if (call.protocolErrors.length > 0) process.exitCode = 1;
  } finally {
    await call.hangup().catch(() => {});
    await stopServer?.();
  }
}

/** @param {string} path */
function loadScript(path) {
  let json;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read the script ${path}: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  try {
    return { steps: validateScript(json), fakeSignals: wantsFakeSignals(json) };
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

/** @param {{ fakeSignals: boolean }} options */
async function startFakeServer({ fakeSignals }) {
  // Imported only here: the real server and its dependencies are not needed to call a remote one.
  const { buildApp } = await import("../src/app.js");
  const { scriptedModel } = await import("./fake-model.js");
  const app = buildApp({ client: /** @type {any} */ (scriptedModel({ fakeSignals })) });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  return { baseUrl: address, stop: () => app.close() };
}

/**
 * @param {SimulatedCall} call
 * @param {import("./script.js").Step[]} steps
 */
async function playScript(call, steps) {
  for (const step of steps) {
    printUnprompted(call);
    if ("say" in step) {
      const { interruptAfterChars } = step;
      console.log(`caller> ${step.say}`);
      let interrupted = false;
      const reply = await call
        .say(step.say, {
          onToken: (_token, textSoFar) => {
            if (interruptAfterChars && !interrupted && textSoFar.length >= interruptAfterChars) {
              interrupted = true;
              call.interrupt(textSoFar.slice(0, interruptAfterChars));
            }
          },
        })
        .catch((error) => {
          // The server may end the call instead of answering. That is an outcome, not a failure of the run.
          if (call.ended?.by === "server") return null;
          throw error;
        });
      if (!reply) return;
      timesToFirstToken.push(reply.timeToFirstTokenMs);
      printReply(reply);
    } else if ("dtmf" in step) {
      const sent = call.dtmf(step.dtmf);
      console.log(`caller> [key ${step.dtmf}]${sent ? "" : "  (not sent: the TwiML does not turn on dtmfDetection)"}`);
    } else if ("silence" in step) {
      console.log(`caller> [silent for ${step.silence} s]`);
      await new Promise((resolve) => setTimeout(resolve, step.silence * 1000));
    } else {
      console.log("caller> [hangs up]");
      return;
    }
    if (call.ended) return;
  }
}

/** @param {SimulatedCall} call */
async function talk(call) {
  const lines = createInterface({ input: process.stdin });
  call.closed.then(() => lines.close());
  /** @type {Promise<unknown>[]} */
  const running = [];
  for await (const line of lines) {
    const text = line.trim();
    if (text === "") continue;
    try {
      printUnprompted(call);
      if (text === "/hangup") break;
      if (text.startsWith("/interrupt")) call.interrupt(text.slice("/interrupt".length).trim());
      else if (text.startsWith("/dtmf")) {
        if (!call.dtmf(text.slice("/dtmf".length).trim())) {
          console.log("! Not sent: the TwiML does not turn on dtmfDetection.");
        }
      } else {
        // Not awaited, so that /interrupt can be typed while the reply is coming in.
        running.push(
          call.say(text).then(
            (reply) => {
              timesToFirstToken.push(reply.timeToFirstTokenMs);
              printReply(reply);
            },
            (error) => console.log(`! ${error instanceof Error ? error.message : error}`),
          ),
        );
      }
    } catch (error) {
      console.log(`! ${error instanceof Error ? error.message : error}`);
    }
    if (call.ended) break;
  }
  await Promise.allSettled(running);
}

/** @param {import("./simulated-call.js").Reply} reply */
function printReply(reply) {
  const timing = reply.timeToFirstTokenMs === null ? "no text" : `first token after ${reply.timeToFirstTokenMs} ms`;
  const note = reply.interrupted ? ", interrupted" : "";
  console.log(`agent> ${reply.text}  (${timing}${reply.lang ? `, ${reply.lang}` : ""}${note})`);
}

/**
 * Prints what the server said on its own since the last time this was called.
 *
 * @param {SimulatedCall} call
 */
function printUnprompted(call) {
  for (const utterance of call.unprompted.slice(unpromptedPrinted)) {
    console.log(`agent> ${utterance.text}  (unprompted${utterance.lang ? `, ${utterance.lang}` : ""})`);
  }
  unpromptedPrinted = call.unprompted.length;
}

/**
 * An opening line or a reaction to silence should show up when it is said, not when the caller next does something.
 *
 * @param {SimulatedCall} call
 */
async function printUnpromptedAsItArrives(call) {
  while (!call.ended) {
    // The longest delay a timer takes; the wait ends when the call does.
    const more = await call.nextUnprompted({ timeoutMs: 2 ** 31 - 1 }).catch(() => null);
    if (!more) return;
    printUnprompted(call);
  }
}

/** @param {SimulatedCall} call */
function printSummary(call) {
  const { turns, p50, p95 } = summarizeLatency(timesToFirstToken);
  const ms = (/** @type {number | null} */ value) => (value === null ? "n/a" : `${value} ms`);
  console.log("");
  console.log(`Turns: ${turns}`);
  console.log(`Time to first token: p50 ${ms(p50)}, p95 ${ms(p95)}`);
  console.log(`Call ended by: ${call.ended?.by ?? "unknown"}`);
  for (const warning of call.warnings) console.log(`Warning: ${warning}`);
  if (call.protocolErrors.length > 0) {
    console.log(`Messages Twilio would have rejected: ${call.protocolErrors.length}`);
    for (const problem of new Set(call.protocolErrors)) console.log(`  ${problem}`);
  }
}

try {
  await main();
  // The in-process server and open handles are closed above; exit explicitly so a lingering socket cannot hang the run.
  process.exit();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
