// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAiCompatibleClient, pickFlashLite, toChatBody } from "../src/llm/openai-compatible.js";
import { parseShift } from "../eval/live-call.js";
import { debriefRequest } from "../src/characters/supervisor.js";

/** A streamed chat completions answer. @param {string[]} deltas */
function sse(deltas) {
  const events = [
    ...deltas.map((content) => ({ choices: [{ delta: { content } }] })),
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } },
  ];
  const text = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("the request is a chat completions body with the system prompt first and plain text content", () => {
  const body = toChatBody(
    {
      model: "m",
      max_tokens: 50,
      system: "Be Dana.",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "text", text: "[signals: none]\nHello?" }] },
      ],
    },
    { reasoning_effort: "low" },
  );
  assert.deepEqual(body, {
    reasoning_effort: "low",
    model: "m",
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 50,
    messages: [
      { role: "system", content: "Be Dana." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "[signals: none]\nHello?" },
    ],
  });
});

test("a streamed answer arrives as text deltas and ends as an Anthropic-shaped message", async () => {
  /** @type {any[]} */
  const sent = [];
  const client = createOpenAiCompatibleClient({
    apiKey: "test-key",
    baseUrl: "https://example.test/v1",
    fetchImpl: /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
      sent.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
      return sse(["Hel", "lo."]);
    }),
  });
  /** @type {string[]} */
  const deltas = [];
  const stream = client.messages.stream({ model: "m", messages: [{ role: "user", content: "hi" }] });
  stream.on("text", (delta) => deltas.push(delta));
  const message = await stream.finalMessage();
  assert.deepEqual(deltas, ["Hel", "lo."]);
  assert.deepEqual(message, {
    content: [{ type: "text", text: "Hello." }],
    stop_reason: "end_turn",
    usage: { input_tokens: 12, output_tokens: 4 },
  });
  assert.equal(sent[0].url, "https://example.test/v1/chat/completions");
  assert.equal(sent[0].auth, "Bearer test-key");
});

test("rate-limit answers are retried within the budget and fail at once without one", async () => {
  let calls = 0;
  const fetchImpl = /** @type {any} */ (async () => {
    calls++;
    return calls === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "0.01" } }) : sse(["ok"]);
  });
  const patient = createOpenAiCompatibleClient({ apiKey: "k", fetchImpl, retryBudgetMs: 5000 });
  const message = await patient.messages.stream({ model: "m", messages: [] }).finalMessage();
  assert.equal(message.content[0]?.text, "ok");
  assert.deepEqual(patient.requests, { count: 2, retries: 1 });

  calls = 0;
  const strict = createOpenAiCompatibleClient({ apiKey: "k", fetchImpl });
  await assert.rejects(strict.messages.stream({ model: "m", messages: [] }).finalMessage(), /status 429/);
});

test("an error names the status but never repeats the request", async () => {
  const client = createOpenAiCompatibleClient({
    apiKey: "k",
    fetchImpl: /** @type {any} */ (async () => new Response("bad model", { status: 400 })),
  });
  await assert.rejects(
    client.messages.stream({ model: "m", messages: [{ role: "user", content: "secret words" }] }).finalMessage(),
    (error) => error instanceof Error && /status 400/.test(error.message) && !error.message.includes("secret words"),
  );
});

test("the client refuses to start without a key", () => {
  assert.throws(() => createOpenAiCompatibleClient({ apiKey: "" }), /LLM_API_KEY/);
});

test("the newest stable Flash-Lite model is picked", () => {
  assert.equal(
    pickFlashLite([
      "gemini-3.6-flash",
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite-preview-09",
      "gemini-3.5-flash-lite",
      "gemini-3.5-flash-lite-tts",
      "gemma-4-31b-it",
    ]),
    "gemini-3.5-flash-lite",
  );
  assert.equal(pickFlashLite(["gemini-3.6-flash"]), null);
});

test("the live run reads outcome and mood curve from the debrief request the server sends", () => {
  const text = debriefRequest({ outcome: "resolved", startMood: 7, endMood: 1, moodCurve: [5, 3, 1], signals: { apology: 1 } });
  assert.deepEqual(parseShift(text), { outcome: "resolved", moodCurve: [7, 5, 3, 1] });
});
