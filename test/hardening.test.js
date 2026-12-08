// @ts-check
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { after, test } from "node:test";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { CallSession } from "../src/call/session.js";
import * as dana from "../src/characters/customer-dana.js";
import { createLimits } from "../src/limits.js";
import { MODEL_MAX_RETRIES, MODEL_TIMEOUT_MS, createLlmClient } from "../src/llm/index.js";
import { createOpenAiCompatibleClient } from "../src/llm/openai-compatible.js";
import { createRejectionLog, handleRelaySocket } from "../src/relay.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

// LEG-38: what happens when things go wrong. A call that breaks must end alone, free its slot and leave nothing running.

/** A reply of the customer: the stage line, then what she says out loud. @param {string} signals @param {string} spoken */
const reply = (signals, spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });
/** A promise that never settles: a model that never finishes. */
const never = /** @type {Promise<void>} */ (new Promise(() => {}));

/** Waits for something that needs real I/O, such as a socket close arriving at the server. @param {() => boolean} condition */
async function eventually(condition, what = "the condition") {
  for (let waited = 0; waited < 3000; waited += 10) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${what} did not come true in time`);
}

/**
 * Collects whatever would take the process down for the length of one test, and removes its handlers afterwards.
 *
 * @param {import("node:test").TestContext} t
 * @returns {unknown[]}
 */
function watchProcess(t) {
  /** @type {unknown[]} */
  const seen = [];
  const record = (/** @type {unknown} */ error) => seen.push(error);
  process.on("unhandledRejection", record);
  process.on("uncaughtException", record);
  t.after(() => {
    process.off("unhandledRejection", record);
    process.off("uncaughtException", record);
  });
  return seen;
}

/** Timers that the session takes, so a test can see which of them are still pending. */
function trackedTimers() {
  /** @type {Set<unknown>} */
  const active = new Set();
  const timers = /** @type {any} */ ({
    setTimeout: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const handle = setTimeout(() => {
        active.delete(handle);
        fn();
      }, ms);
      active.add(handle);
      return handle;
    },
    clearTimeout: (/** @type {any} */ handle) => {
      active.delete(handle);
      clearTimeout(handle);
    },
  });
  return { timers, active };
}

/** Wraps a model client to see which of its streams were aborted. @param {any} client */
function trackAborts(client) {
  /** @type {{ aborted: boolean }[]} */
  const streams = [];
  return {
    streams,
    client: {
      messages: {
        stream(/** @type {unknown} */ params) {
          const stream = client.messages.stream(params);
          const record = { aborted: false };
          const abort = stream.abort;
          stream.abort = () => {
            record.aborted = true;
            abort();
          };
          streams.push(record);
          return stream;
        },
      },
    },
  };
}

/**
 * A WebSocket the way Twilio holds it: it sends what the test says and keeps everything it receives.
 *
 * @param {import("node:test").TestContext} t
 * @param {string} address
 */
async function connect(t, address) {
  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  /** @type {any[]} */
  const received = [];
  socket.on("message", (data) => received.push(JSON.parse(data.toString())));
  await once(socket, "open");
  const closed = new Promise((resolve) => socket.on("close", (code) => resolve(code)));
  /** @param {Record<string, unknown>} message */
  const send = (message) => socket.send(JSON.stringify(message));
  const lasts = () => received.filter((message) => message.type === "text" && message.last).length;
  return {
    socket,
    received,
    closed,
    send,
    /** @param {string} callSid */
    setup: (callSid) => send({ type: "setup", callSid, from: "+15555550142", to: "+15555550101" }),
    /** @param {unknown} voicePrompt */
    prompt: (voicePrompt) => send({ type: "prompt", voicePrompt, last: true }),
    /** Waits until `count` utterances have ended (the opening line is the first). @param {number} count */
    utterances: (count) => eventually(() => lasts() >= count, `${count} utterances`),
    /** Waits until a token with this text arrived. @param {string} text */
    heard: (text) => eventually(() => received.some((message) => message.type === "text" && message.token.includes(text)), `"${text}"`),
  };
}

/**
 * An app with limits for one or two calls, a scripted model and tracked timers.
 *
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {Record<string, unknown>} [session]
 */
async function startApp(t, script, session = {}) {
  const logged = captureLogs(t);
  const failures = watchProcess(t);
  const { client, requests } = fakeClaude(script);
  const tracked = trackAborts(client);
  const { timers, active } = trackedTimers();
  const limits = createLimits();
  const app = buildApp({ client: tracked.client, limits, session: { closingDelayMs: () => 0, timers, ...session } });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  return { address, limits, requests, streams: tracked.streams, active, logged, failures, app };
}

/**
 * The call's WebSocket dies while `inFlight` is going on. What must hold afterwards: the process is fine,
 * the model request was aborted, no timer of the session is pending, and the call's slot is free.
 *
 * @param {Awaited<ReturnType<typeof startApp>>} world
 * @param {{ aborted: boolean }} stream The model request that was running.
 */
async function assertCleanAfterDrop({ limits, active, failures, logged }, stream) {
  await eventually(() => limits.running === 0, "the call's slot to be released");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(stream.aborted, "the model request was not aborted");
  assert.equal(active.size, 0, "a timer of the session is still pending");
  assert.deepEqual(failures, [], "an exception or rejection escaped");
  const ended = parseLogs(logged).filter((line) => line.event === "call_ended");
  assert.equal(ended.length, 1, "the end of the call is reported exactly once");
}

// ---------------------------------------------------------------------------------------------
// 2. The WebSocket dies

test("the WebSocket dies in the middle of a streamed reply", async (t) => {
  const world = await startApp(t, [{ deltas: ["[signals: none]\n", "Well, hello there."], gate: never }]);
  world.limits.admit({ callSid: "CA00000000000000000000000000000a01", from: "+15555550142" });
  const call = await connect(t, world.address);
  call.setup("CA00000000000000000000000000000a01");
  await call.utterances(1);
  call.prompt("Hello?");
  await call.heard("hello there");

  call.socket.terminate();
  await assertCleanAfterDrop(world, /** @type {{ aborted: boolean }} */ (world.streams[0]));
});

// The conversations of this repository have no tools, so there is no tool round to interrupt in the real call.
// `Conversation` still runs one when a model asks for a tool (it answers with an error result, which keeps the
// history valid), and that is the nearest thing: the socket dies while the request after the tool round is running.
test("the WebSocket dies in the middle of a tool round", async (t) => {
  const world = await startApp(t, [
    { toolUses: [{ id: "toolu_1", name: "unknown_tool", input: {} }] },
    { deltas: ["[signals: none]\n", "After the tool."], gate: never },
  ]);
  world.limits.admit({ callSid: "CA00000000000000000000000000000a02", from: "+15555550142" });
  const call = await connect(t, world.address);
  call.setup("CA00000000000000000000000000000a02");
  await call.utterances(1);
  call.prompt("Hello?");
  await call.heard("After the tool.");
  assert.equal(world.requests.length, 2);

  call.socket.terminate();
  await assertCleanAfterDrop(world, /** @type {{ aborted: boolean }} */ (world.streams[1]));
  // What the model saw in the second request: its tool call, answered by an error result.
  const [toolUse, toolResult] = world.requests[1].messages.slice(-2);
  assert.equal(toolUse.role, "assistant");
  assert.equal(toolUse.content[0].type, "tool_use");
  assert.equal(toolResult.role, "user");
  assert.deepEqual([toolResult.content[0].type, toolResult.content[0].tool_use_id, toolResult.content[0].is_error], ["tool_result", "toolu_1", true]);
});

test("the WebSocket dies during the supervisor's debrief", async (t) => {
  const world = await startApp(t, [
    reply("apology, restated_problem", "Okay. So you know it is nine days late."),
    reply("ownership", "Fine. And you will chase it yourself?"),
    reply("concrete_step", "Right. Thank you. That actually helps."),
    { deltas: ["Nice work "], gate: never },
  ]);
  world.limits.admit({ callSid: "CA00000000000000000000000000000a03", from: "+15555550142" });
  const call = await connect(t, world.address);
  call.setup("CA00000000000000000000000000000a03");
  await call.utterances(1);
  for (const [index, text] of ["I am sorry.", "I will sort it out.", "A replacement goes out today."].entries()) {
    call.prompt(text);
    await call.utterances(index + 2);
  }
  await call.heard("Nice work");
  assert.equal(world.requests.length, 4, "the debrief is the fourth model request");

  call.socket.terminate();
  await assertCleanAfterDrop(world, /** @type {{ aborted: boolean }} */ (world.streams[3]));
});

// ---------------------------------------------------------------------------------------------
// 6. A failure while handling one message ends only that call

test("a failure at setup ends that call only: end, close, slot released, the next call goes on", async (t) => {
  const marker = "MARKER-in-the-error-message";
  const logged = captureLogs(t);
  const failures = watchProcess(t);
  const { client } = fakeClaude([{ deltas: ["[signals: none]\n", "Still here."] }]);
  const limits = createLimits();
  // The session's clock is read in `start()`. It fails for the first call only.
  let reads = 0;
  const now = () => {
    if (reads++ === 0) throw new Error(marker);
    return Date.now();
  };
  const app = buildApp({ client, limits, session: { now } });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  limits.admit({ callSid: "CA00000000000000000000000000000b01", from: "+15555550142" });
  limits.admit({ callSid: "CA00000000000000000000000000000b02", from: "+15555550143" });
  assert.equal(limits.running, 2);

  const first = await connect(t, address);
  first.setup("CA00000000000000000000000000000b01");
  assert.equal(await first.closed, 1011);
  assert.deepEqual(first.received, [{ type: "end" }]);
  await eventually(() => limits.running === 1, "the first call's slot to be released");

  const second = await connect(t, address);
  second.setup("CA00000000000000000000000000000b02");
  await second.utterances(1);
  second.prompt("Hello?");
  await second.utterances(2);
  assert.equal(second.received.at(-2).token, "Still here.");
  assert.equal(limits.running, 1, "the second call is still running");

  second.socket.close();
  await eventually(() => limits.running === 0);
  assert.deepEqual(failures, []);
  const events = parseLogs(logged);
  const errors = events.filter((line) => line.event === "error");
  assert.deepEqual(errors, [{ ...errors[0], where: "relay", error: "Error", callId: "000b01" }]);
  assert.equal(events.filter((line) => line.event === "call_ended" && line.callId === "000b01").length, 1);
  assert.ok(!logged.join("\n").includes(marker), "the error message is in the log");
});

test("a failure in a turn that escapes the session ends the call too", async (t) => {
  const logged = captureLogs(t);
  const failures = watchProcess(t);
  const limits = createLimits();
  // `startTurn` runs at the start of a prompt, outside the part of the turn that catches model errors.
  const latency = {
    startTurn: () => {
      throw new Error("MARKER");
    },
  };
  const app = buildApp({ client: fakeClaude([]).client, limits, session: /** @type {any} */ ({ latency }) });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  limits.admit({ callSid: "CA00000000000000000000000000000c01", from: "+15555550142" });

  const call = await connect(t, address);
  call.setup("CA00000000000000000000000000000c01");
  await call.utterances(1);
  call.prompt("Hello?");
  assert.equal(await call.closed, 1011);
  assert.deepEqual(call.received.at(-1), { type: "end" });
  await eventually(() => limits.running === 0);
  assert.deepEqual(failures, []);
  assert.ok(!logged.join("\n").includes("MARKER"));
  assert.deepEqual(parseLogs(logged).filter((line) => line.event === "error").map((line) => line.where), ["relay"]);
});

/** A socket like the one `ws` gives the relay, without a network. */
function fakeSocket() {
  /** @type {string[]} */
  const sent = [];
  /** @type {[number | undefined, string | undefined][]} */
  const closes = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    sent,
    closes,
    send: (/** @type {string} */ data) => sent.push(data),
    close(/** @type {number | undefined} */ code, /** @type {string | undefined} */ reason) {
      closes.push([code, reason]);
      this.readyState = 3;
    },
    terminate() {},
  });
  return socket;
}

test("a failure while the session is built ends the call and calls onClose exactly once", (t) => {
  const logged = captureLogs(t);
  const socket = fakeSocket();
  const closed = /** @type {unknown[]} */ ([]);
  // Reading an option throws inside `new CallSession(...)`.
  const sessionOptions = {
    get silenceMs() {
      throw new Error("MARKER");
    },
  };
  handleRelaySocket(/** @type {any} */ (socket), /** @type {any} */ (fakeClaude([]).client), /** @type {any} */ (sessionOptions), {
    admit: () => true,
    onClose: (callSid) => closed.push(callSid),
  });

  socket.emit("message", JSON.stringify({ type: "setup", callSid: "CA00000000000000000000000000000d01", from: "+15555550142" }));
  assert.deepEqual(socket.sent.map((message) => JSON.parse(message)), [{ type: "end" }]);
  assert.deepEqual(socket.closes, [[1011, "Internal error"]]);
  assert.deepEqual(closed, ["CA00000000000000000000000000000d01"], "the slot is released at once");

  // Nothing else on this socket is looked at, and the close that follows does not report a second time.
  socket.emit("message", JSON.stringify({ type: "prompt", voicePrompt: "Hello?", last: true }));
  socket.emit("close");
  assert.equal(closed.length, 1);
  assert.equal(socket.sent.length, 1);
  assert.ok(!logged.join("\n").includes("MARKER"));
  assert.deepEqual(parseLogs(logged).filter((line) => line.event === "error").map((line) => [line.where, line.callId]), [["relay", "000d01"]]);
});

// ---------------------------------------------------------------------------------------------
// 7. A prompt without text is not something the caller said

test("a prompt without text never reaches the conversation", async (t) => {
  const logged = captureLogs(t);
  const { client, requests } = fakeClaude([{ deltas: ["[signals: none]\n", "Yes?"] }]);
  const limits = createLimits();
  const app = buildApp({ client, limits });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  limits.admit({ callSid: "CA00000000000000000000000000000e01", from: "+15555550142" });

  const call = await connect(t, address);
  call.setup("CA00000000000000000000000000000e01");
  await call.utterances(1);
  for (const voicePrompt of [42, { text: "hi" }, ["hi"], true, null, "", "   \n\t"]) call.prompt(voicePrompt);
  call.send({ type: "prompt", last: true });
  call.prompt("Hello?");
  await call.utterances(2);

  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages.at(-1), { role: "user", content: "[mood: 7]\nHello?" });
  assert.equal(requests[0].messages.length, 3, "seed user, seed assistant and the one real prompt");
  const ignored = parseLogs(logged).filter((line) => line.event === "message_ignored");
  assert.equal(ignored.length, 8);
  assert.ok(ignored.every((line) => line.reason === "prompt without text"));
});

test("the session itself ignores a prompt that is not text", async (t) => {
  captureLogs(t);
  const { client, requests } = fakeClaude([]);
  const session = new CallSession({ client, send: () => {}, silenceMs: 0 });
  t.after(() => session.close());
  session.start();
  for (const text of [5, {}, undefined, "", "  "]) await session.onPrompt(/** @type {any} */ (text));
  assert.equal(requests.length, 0);
});

// ---------------------------------------------------------------------------------------------
// 8. The rejection log is throttled

test("a burst of rejected sockets writes one call_rejected line per window, with the number left out", async (t) => {
  const logged = captureLogs(t);
  const clock = { time: 1_000_000 };
  const app = buildApp({
    client: fakeClaude([]).client,
    limits: createLimits(),
    rejectionLog: { now: () => clock.time, intervalMs: 60_000 },
  });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  /** @param {number} count @param {string} prefix */
  const flood = async (count, prefix) => {
    const calls = await Promise.all(Array.from({ length: count }, () => connect(t, address)));
    calls.forEach((call, index) => call.setup(`${prefix}${index}`));
    assert.deepEqual(await Promise.all(calls.map((call) => call.closed)), Array(count).fill(1008));
  };
  const rejections = () => parseLogs(logged).filter((line) => line.event === "call_rejected");

  await flood(20, "CAmadeup");
  assert.equal(rejections().length, 1);
  assert.equal(rejections()[0].reason, "not admitted");
  assert.equal(rejections()[0].callId.length, 6, "only the short call id is logged");
  assert.ok(!("suppressed" in rejections()[0]));

  clock.time += 59_999;
  await flood(3, "CAmoremadeup");
  assert.equal(rejections().length, 1, "still inside the window");

  clock.time += 1;
  await flood(1, "CAlastone");
  assert.equal(rejections().length, 2);
  assert.equal(rejections()[1].suppressed, 22, "the 19 and the 3 left out since the first line");
});

test("createRejectionLog: no suppressed count when nothing was left out, and 0 turns the throttle off", (t) => {
  const logged = captureLogs(t);
  const clock = { time: 0 };
  const log = createRejectionLog({ now: () => clock.time, intervalMs: 1000 });
  log("CA111111");
  clock.time = 1000;
  log("CA222222");
  const off = createRejectionLog({ now: () => clock.time, intervalMs: 0 });
  off("CA333333");
  off("CA444444");
  const lines = parseLogs(logged);
  assert.equal(lines.length, 4);
  assert.ok(lines.every((line) => !("suppressed" in line)));
  assert.deepEqual(lines.map((line) => line.callId), ["111111", "222222", "333333", "444444"]);
});

// ---------------------------------------------------------------------------------------------
// 4. Model errors: one sentence in character, the call goes on

/** @type {import("node:http").Server[]} */
const servers = [];
after(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

/**
 * A local model provider. `failure` answers the first request, a good reply every later one.
 *
 * @param {(res: import("node:http").ServerResponse) => void} failure
 */
async function flakyProvider(failure) {
  /** @type {{ messages: { role: string, content: string }[] }[]} */
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      if (requests.length === 1) return failure(res);
      const chunk = (/** @type {string} */ content, /** @type {string | null} */ finish = null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`${chunk("[signals: none]\n")}${chunk("Thanks for checking.", "stop")}data: [DONE]\n\n`);
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

for (const [name, failure] of /** @type {const} */ ([
  ["429 (rate limit)", (/** @type {import("node:http").ServerResponse} */ res) => res.writeHead(429, { "retry-after": "1" }).end("{}")],
  ["503 (overloaded)", (/** @type {import("node:http").ServerResponse} */ res) => res.writeHead(503).end("{}")],
  ["no answer at all", () => {}],
])) {
  test(`model error: ${name} gives one spoken sentence in character, a valid history, and the next turn works`, async (t) => {
    const logged = captureLogs(t);
    const failures = watchProcess(t);
    const provider = await flakyProvider(failure);
    // 150 ms stands in for the eight seconds of the real client.
    const client = createOpenAiCompatibleClient({ baseUrl: provider.baseUrl, apiKey: "SECRET-KEY", timeoutMs: 150 });
    const app = buildApp({ client, session: { closingDelayMs: () => 0, silenceMs: 0 } });
    t.after(() => app.close());
    const call = new SimulatedCall({ baseUrl: await app.listen({ port: 0, host: "127.0.0.1" }) });
    t.after(() => call.hangup());
    await call.setup();
    await call.nextUnprompted();

    const failed = await call.say("MARKER-where-is-my-order");
    assert.equal(failed.text, dana.ERROR_LINE, "one fixed sentence, in her voice");
    assert.equal(failed.lang, "en-US");
    assert.equal(provider.requests.length, 1, "no retry on the same provider when none is configured");

    const next = await call.say("Let me look at it.");
    assert.equal(next.text, "Thanks for checking.");
    // What the provider saw in the second request: roles alternate, the failed turn is in the history with its sentence.
    const { messages } = provider.requests[1];
    assert.deepEqual(messages.map((message) => message.role), ["system", "user", "assistant", "user", "assistant", "user"]);
    assert.equal(messages[4]?.content, dana.ERROR_LINE);
    assert.ok(messages[3]?.content.endsWith("MARKER-where-is-my-order"));

    const output = logged.join("\n");
    assert.ok(!output.includes("MARKER") && !output.includes("SECRET-KEY"), "the log has content or a key");
    const errors = parseLogs(logged).filter((line) => line.event === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].where, "model_request");
    assert.deepEqual(failures, []);
  });
}

test("the Anthropic client gives up after eight seconds and retries at most once", () => {
  const client = /** @type {any} */ (createLlmClient({ provider: "anthropic", baseUrl: "http://x", apiKey: "k", model: "m", fallback: null }));
  assert.equal(MODEL_TIMEOUT_MS, 8000);
  assert.equal(client.timeout, MODEL_TIMEOUT_MS);
  assert.equal(client.maxRetries, MODEL_MAX_RETRIES);
  assert.equal(MODEL_MAX_RETRIES, 1);
});

