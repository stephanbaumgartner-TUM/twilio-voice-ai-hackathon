// @ts-check
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { buildApp } from "../src/app.js";
import * as dana from "../src/characters/customer-dana.js";
import { createAnthropicClient } from "../src/llm/anthropic.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { captureLogs, parseLogs } from "./capture-logs.js";

// What a caller hears when the Anthropic provider is slow or refuses: never silence without end.
// Every test makes real requests against a local server, because the limits live in how the SDK behaves.

/** @type {import("node:http").Server[]} */
const servers = [];
after(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

/** One server-sent event in the format of the Messages API. @param {{ type: string, [key: string]: unknown }} data */
const event = (data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;

/** The events of a whole reply with one text block. @param {string[]} deltas */
function replyEvents(deltas) {
  const message = {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "test-model",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 0 },
  };
  return [
    event({ type: "message_start", message }),
    event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    ...deltas.map((text) => event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
    event({ type: "content_block_stop", index: 0 }),
    event({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }),
    event({ type: "message_stop" }),
  ];
}

/**
 * A local stand-in for the Messages API.
 *
 * @param {(res: import("node:http").ServerResponse, request: number) => void} answer
 *   `request` counts from one.
 */
async function provider(answer) {
  const seen = { requests: 0 };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => answer(res, ++seen.requests));
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { baseURL: `http://127.0.0.1:${port}`, seen };
}

const SSE = { "content-type": "text/event-stream" };
/** @type {import("@anthropic-ai/sdk").Anthropic.MessageStreamParams} */
const REQUEST = { model: "test-model", max_tokens: 16, messages: [{ role: "user", content: "Hello" }] };

/** @param {unknown} error */
const isTimeout = (error) =>
  error instanceof Error && error.name === "ModelProviderError" && /** @type {{ code?: string }} */ (error).code === "timeout";

test("a reply that stalls after it began is cancelled once nothing has arrived for the limit", async () => {
  // The headers and the first events arrive at once, then nothing. The SDK's own timeout is over by then.
  const { baseURL, seen } = await provider((res) => {
    res.writeHead(200, SSE);
    res.write(replyEvents(["Hello"]).slice(0, 3).join(""));
  });
  const client = createAnthropicClient({ apiKey: "SECRET-KEY", baseURL, timeoutMs: 200 });
  const started = Date.now();
  const stream = client.messages.stream(REQUEST);
  /** @type {string[]} */
  const heard = [];
  stream.on("text", (delta) => heard.push(delta));

  await assert.rejects(stream.finalMessage(), isTimeout);
  const waited = Date.now() - started;
  assert.ok(waited >= 190 && waited < 2000, `gave up after ${waited} ms`);
  assert.deepEqual(heard, ["Hello"], "what arrived before the stall was passed on");
  assert.equal(seen.requests, 1, "no second request");
});

test("a provider that never answers gives the same timeout error", async () => {
  const { baseURL, seen } = await provider(() => {});
  const client = createAnthropicClient({ apiKey: "SECRET-KEY", baseURL, timeoutMs: 200 });
  const started = Date.now();
  await assert.rejects(client.messages.stream(REQUEST).finalMessage(), isTimeout);
  assert.ok(Date.now() - started < 2000);
  assert.equal(seen.requests, 1, "no second request");
});

for (const status of [429, 503]) {
  test(`a ${status} with a long Retry-After fails at once instead of sleeping through it`, async () => {
    const { baseURL, seen } = await provider((res) => {
      res.writeHead(status, { "retry-after": "30", "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "busy" } }));
    });
    const client = createAnthropicClient({ apiKey: "SECRET-KEY", baseURL, timeoutMs: 5000 });
    const started = Date.now();
    await assert.rejects(
      client.messages.stream(REQUEST).finalMessage(),
      (error) => error instanceof Anthropic.APIError && error.status === status,
    );
    assert.ok(Date.now() - started < 1500, "the error arrived without waiting for Retry-After or the timeout");
    assert.equal(seen.requests, 1, "no retry");
  });
}

test("a slow reply is not cut off as long as it keeps arriving", async () => {
  // Six events, 150 ms apart: longer in total than the limit, but never silent for that long.
  const { baseURL } = await provider((res) => {
    res.writeHead(200, SSE);
    const events = replyEvents(["Thanks ", "for ", "waiting."]);
    const timer = setInterval(() => {
      res.write(/** @type {string} */ (events.shift()));
      if (events.length === 0) {
        clearInterval(timer);
        res.end();
      }
    }, 150);
  });
  const client = createAnthropicClient({ apiKey: "SECRET-KEY", baseURL, timeoutMs: 600 });
  const started = Date.now();
  const stream = client.messages.stream(REQUEST);
  /** @type {string[]} */
  const heard = [];
  stream.on("text", (delta) => heard.push(delta));

  const message = await stream.finalMessage();
  assert.ok(Date.now() - started > 600, "the whole reply took longer than the limit");
  assert.deepEqual(heard, ["Thanks ", "for ", "waiting."]);
  assert.equal(message.content.length, 1);
  assert.deepEqual([message.content[0].type, /** @type {{ text?: string }} */ (message.content[0]).text], ["text", "Thanks for waiting."]);
  assert.equal(message.stop_reason, "end_turn");
  assert.deepEqual([message.usage?.input_tokens, message.usage?.output_tokens], [5, 7]);
});

test("abort() cancels a stalled reply at once and is not reported as a timeout", async () => {
  const { baseURL } = await provider((res) => {
    res.writeHead(200, SSE);
    res.write(replyEvents(["Hello"]).slice(0, 3).join(""));
  });
  const client = createAnthropicClient({ apiKey: "SECRET-KEY", baseURL, timeoutMs: 5000 });
  const stream = client.messages.stream(REQUEST);
  const settled = stream.finalMessage().then(
    () => "resolved",
    (error) => error,
  );
  await new Promise((resolve) => stream.on("text", resolve));
  const started = Date.now();
  stream.abort();

  const error = await settled;
  assert.ok(error instanceof Anthropic.APIUserAbortError, "the SDK's own abort error");
  assert.ok(Date.now() - started < 1000);
});

test("a request that fails before anyone asked for its final message does not become an unhandled rejection", async (t) => {
  /** @type {unknown[]} */
  const unhandled = [];
  const onUnhandled = (/** @type {unknown} */ reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const { baseURL } = await provider((res) => res.writeHead(503, { "content-type": "application/json" }).end("{}"));
  const client = createAnthropicClient({ apiKey: "SECRET-KEY", baseURL, timeoutMs: 5000 });

  const failing = client.messages.stream(REQUEST);
  const aborted = client.messages.stream(REQUEST);
  aborted.abort();
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.deepEqual(unhandled, []);
  await assert.rejects(failing.finalMessage(), (error) => error instanceof Anthropic.APIError && error.status === 503);
  await assert.rejects(aborted.finalMessage(), (error) => error instanceof Anthropic.APIUserAbortError);
});

test("in a call, a stalled Anthropic reply becomes the character's error sentence and the next turn works", async (t) => {
  const logged = captureLogs(t);
  const { baseURL, seen } = await provider((res, request) => {
    res.writeHead(200, SSE);
    if (request === 1) return void res.write(replyEvents(["[signals: none]\n"]).slice(0, 2).join(""));
    res.end(replyEvents(["[signals: none]\n", "Thanks for checking."]).join(""));
  });
  // One second stands in for the eight of the real client; the good second reply has that long to begin.
  const client = createAnthropicClient({ apiKey: "SECRET-KEY", baseURL, timeoutMs: 1_000 });
  const app = buildApp({ client, session: { closingDelayMs: () => 0, silenceMs: 0 } });
  t.after(() => app.close());
  const call = new SimulatedCall({ baseUrl: await app.listen({ port: 0, host: "127.0.0.1" }) });
  t.after(() => call.hangup());
  await call.setup();
  await call.nextUnprompted();

  const failed = await call.say("MARKER-where-is-my-order");
  assert.equal(failed.text, dana.ERROR_LINE, "one fixed sentence, in her voice");
  assert.equal(seen.requests, 1, "no second request for the failed turn");

  const next = await call.say("Let me look at it.");
  assert.equal(next.text, "Thanks for checking.");

  const output = logged.join("\n");
  assert.ok(!output.includes("MARKER") && !output.includes("SECRET-KEY"), "the log has content or a key");
  const errors = parseLogs(logged).filter((line) => line.event === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].where, "model_request");
  assert.equal(errors[0].error, "ModelProviderError, code timeout, provider primary");
});
