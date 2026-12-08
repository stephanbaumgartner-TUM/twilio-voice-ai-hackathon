// @ts-check
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, afterEach, test } from "node:test";
import { Conversation } from "../src/agent.js";
import { createLlmClient } from "../src/llm/index.js";
import { createOpenAiCompatibleClient } from "../src/llm/openai-compatible.js";
import { errorSummary, setLogDestination } from "../src/log.js";

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {unknown} delta @param {string | null} [finish] */
const chunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: delta }, finish_reason: finish }] })}\n\n`;

/**
 * @typedef {object} Seen
 * @property {Record<string, any>} body
 * @property {import("node:http").IncomingHttpHeaders} headers
 * @property {string} url
 * @property {Promise<void>} closed Resolves when the connection to the client is gone.
 */

const servers = /** @type {import("node:http").Server[]} */ ([]);
after(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

/**
 * A local provider. `handler` writes the answer.
 *
 * @param {(res: import("node:http").ServerResponse, seen: Seen) => void | Promise<void>} handler
 */
async function provider(handler) {
  /** @type {Seen[]} */
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      /** @type {Seen} */
      const seen = {
        body: JSON.parse(raw),
        headers: req.headers,
        url: req.url ?? "",
        closed: new Promise((resolve) => res.on("close", resolve)),
      };
      requests.push(seen);
      Promise.resolve(handler(res, seen)).catch(() => res.destroy());
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

/**
 * Waits for a promise, but fails with a clear message instead of hanging the suite.
 *
 * @param {Promise<unknown>} promise
 * @param {string} what
 */
async function within(promise, what, ms = 3000) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `fn` with the log lines kept off standard output and returns the fallback warnings as "<level> <event> <reason>".
 *
 * @param {() => Promise<void>} fn
 */
async function quietly(fn) {
  /** @type {string[]} */
  const lines = [];
  setLogDestination({ write: (line) => lines.push(String(line)) });
  try {
    await fn();
  } finally {
    setLogDestination();
  }
  return lines
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.event === "model_fallback")
    .map((entry) => `${entry.level} ${entry.event} ${entry.reason}`);
}

/** @param {import("node:http").ServerResponse} res */
const sse = (res) => res.writeHead(200, { "content-type": "text/event-stream" });

/** Replies with the given SSE text in one piece. @param {string} body */
const reply = (body) => (/** @type {import("node:http").ServerResponse} */ res) => {
  sse(res);
  res.end(body);
};

/**
 * @param {import("../src/llm/types.js").ModelStream} stream
 * @returns {string[]}
 */
function collect(stream) {
  /** @type {string[]} */
  const deltas = [];
  stream.on("text", (delta) => deltas.push(delta));
  return deltas;
}

const params = (/** @type {object} */ extra = {}) => ({
  model: "primary-model",
  max_tokens: 100,
  system: "Be brief.",
  messages: [{ role: /** @type {const} */ ("user"), content: "Hi" }],
  ...extra,
});

/** @type {unknown[]} */
let unhandled = [];
const onUnhandled = (/** @type {unknown} */ reason) => unhandled.push(reason);
process.on("unhandledRejection", onUnhandled);
after(() => process.off("unhandledRejection", onUnhandled));
afterEach(async () => {
  // Rejections are reported a tick after they happen.
  await sleep(20);
  assert.deepEqual(unhandled, [], "an unhandled promise rejection escaped");
  unhandled = [];
});

test("streams the deltas in order and sends the translated request", async () => {
  const { baseUrl, requests } = await provider(reply(`${chunk("Hello ")}${chunk("there.", "stop")}data: [DONE]\n\n`));
  const client = createOpenAiCompatibleClient({ baseUrl, apiKey: "secret-key" });

  const stream = client.messages.stream(
    params({
      reasoning_effort: "none",
      messages: [
        { role: "user", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
        { role: "assistant", content: "ok" },
        { role: "user", content: "three" },
      ],
    }),
  );
  const deltas = collect(stream);
  const message = await stream.finalMessage();

  assert.deepEqual(deltas, ["Hello ", "there."]);
  assert.deepEqual(message, {
    role: "assistant",
    content: [{ type: "text", text: "Hello there." }],
    stop_reason: "end_turn",
  });
  assert.equal(requests[0].url, "/v1/chat/completions");
  assert.equal(requests[0].headers.authorization, "Bearer secret-key");
  assert.deepEqual(requests[0].body, {
    reasoning_effort: "none",
    stream_options: { include_usage: true },
    model: "primary-model",
    max_tokens: 100,
    stream: true,
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: "one\ntwo" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "three" },
    ],
  });
  assert.equal(stream.responseHeaders?.get("content-type"), "text/event-stream");
});

test("a model set on the client overrides the one of the request", async () => {
  const { baseUrl, requests } = await provider(reply("data: [DONE]\n\n"));
  const client = createOpenAiCompatibleClient({ baseUrl, apiKey: "k", model: "pinned" });
  await client.messages.stream(params()).finalMessage();
  assert.equal(requests[0].body.model, "pinned");
});

test("reads events split across network chunks, also inside a multi-byte character", async () => {
  const bytes = Buffer.from(`${chunk("café € \u{1F600}")}${chunk("!", "stop")}data: [DONE]\n\n`);
  const { baseUrl } = await provider(async (res) => {
    sse(res);
    // Three bytes at a time cuts the two-, three- and four-byte characters and the lines in pieces.
    for (let offset = 0; offset < bytes.length; offset += 3) {
      res.write(bytes.subarray(offset, offset + 3));
      await sleep(1);
    }
    res.end();
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  const deltas = collect(stream);
  await stream.finalMessage();
  assert.equal(deltas.join(""), "café € \u{1F600}!");
});

test("copes with CRLF, comments, empty choices and a stream that ends without [DONE]", async () => {
  const usage = `data: ${JSON.stringify({ choices: [], usage: { total_tokens: 3 } })}\r\n\r\n`;
  const body = `: keep-alive\r\n${chunk("A").replaceAll("\n", "\r\n")}event: ignored\r\n${usage}${chunk("B", "stop").replaceAll("\n", "\r\n")}`;
  const { baseUrl } = await provider(reply(body.trimEnd()));
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  const deltas = collect(stream);
  const message = await stream.finalMessage();
  assert.deepEqual(deltas, ["A", "B"]);
  assert.equal(message.stop_reason, "end_turn");
});

test("a CRLF that is split between two chunks does not end an event early", async () => {
  // One event of two `data:` lines. The first chunk ends exactly between the \r and the \n of the first
  // line. A reader that takes the lone \r for a line end reads the \n as an empty line: the event ends
  // after its first half, and neither half is a complete JSON document.
  const { baseUrl } = await provider(async (res) => {
    sse(res);
    res.write('data: {"choices":[{"index":0,"delta":\r');
    await sleep(40);
    res.write('\ndata: {"content":"X"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    res.end();
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  const deltas = collect(stream);
  await stream.finalMessage();
  assert.deepEqual(deltas, ["X"]);
});

test("maps finish_reason to stop_reason", async () => {
  /** @type {[string | null, string][]} */
  const cases = [
    ["stop", "end_turn"],
    ["length", "max_tokens"],
    ["content_filter", "refusal"],
    ["something_new", "end_turn"],
    [null, "end_turn"],
  ];
  for (const [finish, expected] of cases) {
    const { baseUrl } = await provider(reply(`${chunk("x", finish)}data: [DONE]\n\n`));
    const message = await createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params()).finalMessage();
    assert.equal(message.stop_reason, expected, String(finish));
  }
});

test("an empty reply has no content blocks", async () => {
  const { baseUrl } = await provider(reply(`${chunk("", "content_filter")}data: [DONE]\n\n`));
  const message = await createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params()).finalMessage();
  assert.deepEqual(message, { role: "assistant", content: [], stop_reason: "refusal" });
});

test("abort in the middle closes the connection and emits nothing afterwards", async () => {
  const { baseUrl, requests } = await provider(async (res) => {
    sse(res);
    res.write(chunk("first "));
    await sleep(60);
    res.write(chunk("never heard"));
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  /** @type {string[]} */
  const deltas = [];
  stream.on("text", (delta) => {
    deltas.push(delta);
    stream.abort();
    stream.abort(); // A second call must be harmless.
  });

  await assert.rejects(stream.finalMessage(), { name: "APIUserAbortError" });
  await requests[0].closed;
  await sleep(100);
  assert.deepEqual(deltas, ["first "]);
});

test("abort before the request has connected, and without anyone awaiting the result", async () => {
  let wroteToLiveConnection = false;
  const { baseUrl, requests } = await provider(async (res) => {
    await sleep(150);
    if (!res.destroyed) {
      wroteToLiveConnection = true;
      reply(chunk("late"))(res);
    }
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  const deltas = collect(stream);
  stream.abort();
  // finalMessage() is not awaited here: the afterEach check proves no rejection escapes.
  await sleep(400);
  assert.equal(wroteToLiveConnection, false, "the connection was still open after the abort");
  if (requests.length > 0) await within(requests[0].closed, "the connection to be closed");
  assert.deepEqual(deltas, []);
  await assert.rejects(stream.finalMessage(), { name: "APIUserAbortError" });
});

test("a failed request that nobody awaits does not escape as an unhandled rejection", async () => {
  const { baseUrl } = await provider((res) => {
    res.writeHead(401).end("{}");
  });
  createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  await sleep(50);
});

test("429 goes once to the fallback, with the fallback's model", async () => {
  const primary = await provider((res) => {
    res.writeHead(429, { "retry-after": "3" }).end("{}");
  });
  const fallback = await provider(reply(`${chunk("From the fallback.", "stop")}data: [DONE]\n\n`));
  const client = createOpenAiCompatibleClient({
    baseUrl: primary.baseUrl,
    apiKey: "primary-key",
    fallback: { baseUrl: fallback.baseUrl, apiKey: "fallback-key", model: "fallback-model" },
  });

  const warnings = await quietly(async () => {
    const stream = client.messages.stream(params());
    const deltas = collect(stream);
    await stream.finalMessage();
    assert.deepEqual(deltas, ["From the fallback."]);
    assert.equal(stream.servedBy, "fallback");
  });

  assert.equal(primary.requests.length, 1);
  assert.equal(fallback.requests.length, 1);
  assert.equal(fallback.requests[0].body.model, "fallback-model");
  assert.equal(fallback.requests[0].headers.authorization, "Bearer fallback-key");
  assert.deepEqual(warnings, ["warn model_fallback status 429"]);
});

test("a provider that does not answer in time hands over to the fallback", async () => {
  const primary = await provider(async () => {
    await sleep(500); // never answers within the timeout
  });
  const fallback = await provider(reply(`${chunk("ok", "stop")}data: [DONE]\n\n`));
  const client = createOpenAiCompatibleClient({
    baseUrl: primary.baseUrl,
    apiKey: "k",
    timeoutMs: 50,
    fallback: { baseUrl: fallback.baseUrl, apiKey: "k", model: "m" },
  });
  await quietly(async () => {
    const message = await client.messages.stream(params()).finalMessage();
    assert.deepEqual(message.content, [{ type: "text", text: "ok" }]);
  });
});

test("an unreachable provider hands over to the fallback", async () => {
  const fallback = await provider(reply(`${chunk("ok", "stop")}data: [DONE]\n\n`));
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    fallback: { baseUrl: fallback.baseUrl, apiKey: "k", model: "m" },
  });
  const warnings = await quietly(async () => {
    await client.messages.stream(params()).finalMessage();
  });
  assert.equal(fallback.requests.length, 1);
  assert.deepEqual(warnings, ["warn model_fallback network"]);
});

test("429 without a fallback rejects with the status and leaks nothing", async () => {
  const marker = "MARKER-caller-said-this";
  const { baseUrl } = await provider((res, seen) => {
    // The body quotes the request, as real providers do.
    res.writeHead(429).end(JSON.stringify({ error: { message: `bad request: ${JSON.stringify(seen.body)}` } }));
  });
  const client = createOpenAiCompatibleClient({ baseUrl: `${baseUrl}?key=URLKEY`, apiKey: "SECRET-KEY" });
  const stream = client.messages.stream(params({ messages: [{ role: "user", content: marker }] }));

  const error = await stream.finalMessage().then(
    () => assert.fail("expected a rejection"),
    (/** @type {any} */ caught) => caught,
  );
  assert.equal(error.status, 429);
  assert.equal(error.provider, "primary");
  for (const secret of [marker, "SECRET-KEY", "URLKEY", "bad request"]) {
    assert.ok(!String(error.message).includes(secret), `message leaks ${secret}`);
    assert.ok(!String(error.stack).includes(secret), `stack leaks ${secret}`);
  }
  assert.equal(errorSummary(error), "ModelProviderError, status 429, provider primary");
});

test("other 4xx answers do not trigger the fallback", async () => {
  for (const status of [400, 401, 403, 404]) {
    const primary = await provider((res) => {
      res.writeHead(status).end("{}");
    });
    const fallback = await provider(reply("data: [DONE]\n\n"));
    const client = createOpenAiCompatibleClient({
      baseUrl: primary.baseUrl,
      apiKey: "k",
      fallback: { baseUrl: fallback.baseUrl, apiKey: "k", model: "m" },
    });
    await assert.rejects(client.messages.stream(params()).finalMessage(), { status, provider: "primary" });
    assert.equal(fallback.requests.length, 0, `status ${status}`);
  }
});

test("a failure after the first text does not switch to the fallback", async () => {
  const primary = await provider(async (res) => {
    sse(res);
    res.write(chunk("Half a sent"));
    await sleep(10);
    res.write(`data: ${JSON.stringify({ error: { code: 500, message: "boom" } })}\n\n`);
    res.end();
  });
  const fallback = await provider(reply("data: [DONE]\n\n"));
  const client = createOpenAiCompatibleClient({
    baseUrl: primary.baseUrl,
    apiKey: "k",
    fallback: { baseUrl: fallback.baseUrl, apiKey: "k", model: "m" },
  });
  const stream = client.messages.stream(params());
  const deltas = collect(stream);
  await assert.rejects(stream.finalMessage(), { status: 500, provider: "primary" });
  assert.deepEqual(deltas, ["Half a sent"]);
  assert.equal(fallback.requests.length, 0);
});

test("a connection that drops after the first text surfaces as an error", async () => {
  const { baseUrl } = await provider(async (res) => {
    sse(res);
    res.write(chunk("Half"));
    await sleep(10);
    res.destroy();
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  await assert.rejects(stream.finalMessage(), { name: "ModelProviderError", provider: "primary" });
});

test("tools are rejected synchronously", () => {
  const client = createOpenAiCompatibleClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k" });
  const tool = { name: "t", description: "d", input_schema: { type: "object", properties: {} } };
  assert.throws(() => client.messages.stream(params({ tools: [tool] })), /does not support tools/);
  assert.throws(
    () =>
      client.messages.stream(
        params({
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "t", input: {} }] },
          ],
        }),
      ),
    /only supports text/,
  );
  assert.throws(
    () =>
      client.messages.stream(
        params({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }] }),
      ),
    /only supports text/,
  );
  // An empty tools array is the same as none.
  assert.doesNotThrow(() => client.messages.stream(params({ tools: [] })).abort());
});

test("createLlmClient names the missing variable and never a key", () => {
  const base = { provider: "openai-compatible", baseUrl: "http://x", apiKey: "", model: "m", fallback: null };
  assert.throws(() => createLlmClient(base), /LLM_API_KEY/);
  assert.throws(() => createLlmClient({ ...base, provider: "anthropic" }), /ANTHROPIC_API_KEY/);
  assert.throws(
    () => createLlmClient({ ...base, apiKey: "SECRET", fallback: { baseUrl: "http://y", apiKey: "", model: "m", requestOptions: {} } }),
    (/** @type {Error} */ error) => /LLM_FALLBACK_API_KEY/.test(error.message) && !error.message.includes("SECRET"),
  );
  assert.throws(
    () => createLlmClient({ ...base, apiKey: "k", fallback: { baseUrl: "http://y", apiKey: "k", model: "", requestOptions: {} } }),
    /LLM_FALLBACK_MODEL/,
  );
  assert.throws(() => createLlmClient({ ...base, provider: "nonsense" }), /Unknown LLM_PROVIDER "nonsense"/);
  assert.equal(typeof createLlmClient({ ...base, apiKey: "k" }).messages.stream, "function");
  assert.equal(typeof createLlmClient({ ...base, provider: "anthropic", apiKey: "k" }).messages.stream, "function");
});

/** @param {Partial<ConstructorParameters<typeof Conversation>[0]>} [options] */
function conversationOn(/** @type {import("../src/llm/types.js").ModelClient} */ client, options) {
  /** @type {{ token: string, last: boolean }[]} */
  const spoken = [];
  const conversation = new Conversation({
    client,
    system: "You are a test character.",
    model: "m",
    maxTokens: 50,
    lines: { error: "Sorry, trouble.", noAnswer: "Sorry, nothing." },
    say: (token, last) => spoken.push({ token, last }),
    ...options,
  });
  return { conversation, spoken, text: () => spoken.map(({ token }) => token).join("") };
}

test("a real Conversation runs on the adapter, including an interruption", async () => {
  let call = 0;
  const { baseUrl, requests } = await provider(async (res) => {
    sse(res);
    if (++call === 1) {
      res.write(chunk("First sentence. "));
      await sleep(10);
      res.write(chunk("Second sentence. "));
      await sleep(300); // the caller interrupts here
      res.write(chunk("Third sentence.", "stop"));
      res.end();
    } else {
      res.write(chunk("Sure.", "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    }
  });
  const { conversation, text } = conversationOn(createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }));

  const first = conversation.respond("Hello");
  while (!text().includes("Second")) await sleep(5);
  conversation.interrupt("First sentence.");
  await first;
  await requests[0].closed;

  assert.deepEqual(conversation.messages, [
    { role: "user", content: "Hello" },
    { role: "assistant", content: "First sentence." },
  ]);

  await conversation.respond("Go on");
  assert.deepEqual(
    requests[1].body.messages.map((/** @type {{ role: string }} */ message) => message.role),
    ["system", "user", "assistant", "user"],
  );
  assert.equal(requests[1].body.messages[2].content, "First sentence.");
  assert.equal(conversation.messages.at(-1)?.role, "assistant");
});

test("a Conversation speaks its error line when the provider fails, and logs nothing but the summary", async () => {
  const { baseUrl } = await provider((res) => {
    res.writeHead(500).end("MARKER-in-body");
  });
  const { conversation, text } = conversationOn(createOpenAiCompatibleClient({ baseUrl, apiKey: "SECRET-KEY" }));
  /** @type {string[]} */
  const lines = [];
  setLogDestination({ write: (line) => lines.push(String(line)) });
  try {
    await conversation.respond("hello");
  } finally {
    setLogDestination();
  }
  assert.equal(text(), "Sorry, trouble.");
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /MARKER|SECRET|hello/);
  const entry = JSON.parse(lines[0]);
  delete entry.time;
  assert.deepEqual(entry, {
    level: "error",
    event: "error",
    where: "model_request",
    error: "ModelProviderError, status 500, provider primary",
  });
});

// ---------------------------------------------------------------------------------------------
// Fallback triggers

const okBody = (/** @type {string} */ text) => `${chunk(text, "stop")}data: [DONE]\n\n`;

/**
 * @param {string} baseUrl
 * @param {string} fallbackUrl
 * @param {{ timeoutMs?: number, requestOptions?: Record<string, unknown> }} [options]
 */
const withFallback = (baseUrl, fallbackUrl, { timeoutMs, requestOptions } = {}) =>
  createOpenAiCompatibleClient({
    baseUrl,
    apiKey: "k",
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    fallback: { baseUrl: fallbackUrl, apiKey: "fk", model: "fm", ...(requestOptions ? { requestOptions } : {}) },
  });

/** Runs a stream to the end and returns what the listener heard and what the stream said. @param {import("../src/llm/types.js").ModelClient} client */
async function run(client) {
  const stream = client.messages.stream(params());
  const deltas = collect(stream);
  const message = await stream.finalMessage();
  return { deltas, message, servedBy: stream.servedBy };
}

test("a 5xx answer goes to the fallback", async () => {
  const primary = await provider((res) => {
    res.writeHead(503).end("{}");
  });
  const fallback = await provider(reply(okBody("fallback says hi")));
  await quietly(async () => {
    const { deltas, servedBy } = await run(withFallback(primary.baseUrl, fallback.baseUrl));
    assert.deepEqual(deltas, ["fallback says hi"]);
    assert.equal(servedBy, "fallback");
  });
});

test("an error event before any text goes to the fallback", async () => {
  const primary = await provider(reply(`data: ${JSON.stringify({ error: { code: 503, message: "overloaded" } })}\n\n`));
  const fallback = await provider(reply(okBody("fallback says hi")));
  await quietly(async () => {
    const { deltas } = await run(withFallback(primary.baseUrl, fallback.baseUrl));
    assert.deepEqual(deltas, ["fallback says hi"]);
  });
  assert.equal(fallback.requests.length, 1);
});

test("a first delta of only whitespace does not block the fallback", async () => {
  const primary = await provider(
    reply(`${chunk("\n")}data: ${JSON.stringify({ error: { code: 503, message: "overloaded" } })}\n\n`),
  );
  const fallback = await provider(reply(okBody("real answer")));
  await quietly(async () => {
    const { message } = await run(withFallback(primary.baseUrl, fallback.baseUrl));
    assert.equal(fallback.requests.length, 1);
    assert.match(JSON.stringify(message.content), /real answer/);
  });
});

test("a 200 that is not an event stream is a protocol error and goes to the fallback", async () => {
  const bodies = [
    ["application/json", JSON.stringify({ error: { code: 429, message: "MARKER-body" } })],
    ["application/json", JSON.stringify({ choices: [{ message: { content: "MARKER-body" }, finish_reason: "stop" }] })],
    ["text/plain", ""],
    ["text/html", "<html>MARKER-body</html>"],
    // Looks like a stream but is not declared as one: only the Content-Type check catches it.
    ["application/json", okBody("MARKER-body")],
  ];
  for (const [type, body] of bodies) {
    const primary = await provider((res) => {
      res.writeHead(200, { "content-type": type }).end(body);
    });
    const fallback = await provider(reply(okBody("from fallback")));
    await quietly(async () => {
      const { deltas, servedBy } = await run(withFallback(primary.baseUrl, fallback.baseUrl));
      assert.deepEqual(deltas, ["from fallback"], type);
      assert.equal(servedBy, "fallback");
    });

    // Without a fallback it is an error that does not quote the body.
    const error = await createOpenAiCompatibleClient({ baseUrl: primary.baseUrl, apiKey: "k" })
      .messages.stream(params())
      .finalMessage()
      .then(
        () => assert.fail(`${type} body was accepted as a reply`),
        (/** @type {any} */ caught) => caught,
      );
    assert.equal(error.name, "ModelProviderError");
    assert.equal(error.code, "protocol");
    assert.ok(!String(error.message).includes("MARKER-body"));
  }
});

test("an event stream that ends without [DONE] and without a finish reason is a protocol error", async () => {
  // Cut off in the middle of an event, with text already spoken: an error, not a finished reply.
  const cut = await provider(reply(`${chunk("Half a sen")}data: {"choices":[{"delta":{"content":"tence`));
  const stream = createOpenAiCompatibleClient({ baseUrl: cut.baseUrl, apiKey: "k" }).messages.stream(params());
  const deltas = collect(stream);
  await assert.rejects(stream.finalMessage(), { name: "ModelProviderError", code: "protocol" });
  assert.deepEqual(deltas, ["Half a sen"]);

  // An empty event stream, and one that only has comments.
  for (const body of ["", ": keep-alive\n\n"]) {
    const empty = await provider(reply(body));
    const fallback = await provider(reply(okBody("from fallback")));
    await assert.rejects(
      createOpenAiCompatibleClient({ baseUrl: empty.baseUrl, apiKey: "k" }).messages.stream(params()).finalMessage(),
      { name: "ModelProviderError", code: "protocol" },
    );
    await quietly(async () => {
      const { deltas: heard } = await run(withFallback(empty.baseUrl, fallback.baseUrl));
      assert.deepEqual(heard, ["from fallback"]);
    });
  }
});

test("a finish reason without [DONE] is a complete reply", async () => {
  const { baseUrl } = await provider(reply(chunk("Fine.", "stop")));
  const { message } = await run(createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }));
  assert.deepEqual(message.content, [{ type: "text", text: "Fine." }]);
});

test("only the first choice is read", async () => {
  const body = (/** @type {object[]} */ choices) => `data: ${JSON.stringify({ choices })}\n\n`;
  const { baseUrl } = await provider(
    reply(
      body([{ index: 1, delta: { content: "NO " } }]) +
        body([
          { index: 1, delta: { content: "NO " } },
          { index: 0, delta: { content: "yes " } },
        ]) +
        body([{ delta: { content: "also yes" }, finish_reason: "stop" }]) +
        body([{ index: 1, delta: { content: "NO" }, finish_reason: "length" }]),
    ),
  );
  const { deltas, message } = await run(createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }));
  assert.deepEqual(deltas, ["yes ", "also yes"]);
  assert.equal(message.stop_reason, "end_turn");
});

// ---------------------------------------------------------------------------------------------
// Provider-specific request options

test("the fallback gets its own request options and never the first provider's", async () => {
  const primary = await provider((res) => {
    res.writeHead(500).end("{}");
  });
  const fallback = await provider(reply(okBody("ok")));
  const client = withFallback(primary.baseUrl, fallback.baseUrl, { requestOptions: { top_k: 5 } });
  await quietly(async () => {
    const stream = client.messages.stream(params({ reasoning_effort: "minimal" }));
    await stream.finalMessage();
  });
  assert.equal(primary.requests[0].body.reasoning_effort, "minimal");
  assert.equal(fallback.requests[0].body.reasoning_effort, undefined);
  assert.equal(fallback.requests[0].body.top_k, 5);
  assert.equal(primary.requests[0].body.top_k, undefined);

  // Without options of its own the fallback gets none.
  const plain = await provider(reply(okBody("ok")));
  await quietly(async () => {
    await withFallback(primary.baseUrl, plain.baseUrl)
      .messages.stream(params({ reasoning_effort: "minimal" }))
      .finalMessage();
  });
  const { model, messages, stream, max_tokens: maxTokens, ...rest } = plain.requests[0].body;
  assert.deepEqual(rest, { stream_options: { include_usage: true } });
  assert.ok(model && messages && stream && maxTokens);
});

test("token counts are asked for and reported, and a provider that sends none leaves them out", async () => {
  const usage = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } })}\n\n`;
  const counting = await provider(reply(`${chunk("Hi.", "stop")}${usage}data: [DONE]\n\n`));
  const message = await createOpenAiCompatibleClient({ baseUrl: counting.baseUrl, apiKey: "k" })
    .messages.stream(params())
    .finalMessage();
  assert.deepEqual(message.usage, { input_tokens: 12, output_tokens: 3 });
  assert.deepEqual(counting.requests[0].body.stream_options, { include_usage: true });

  const silent = await provider(reply(okBody("Hi.")));
  const plain = await createOpenAiCompatibleClient({ baseUrl: silent.baseUrl, apiKey: "k" })
    .messages.stream(params())
    .finalMessage();
  assert.equal("usage" in plain, false);

  // Counts that are not numbers are not counts.
  const odd = await provider(reply(`${chunk("Hi.", "stop")}data: {"choices":[],"usage":{"prompt_tokens":"12"}}\n\ndata: [DONE]\n\n`));
  const strange = await createOpenAiCompatibleClient({ baseUrl: odd.baseUrl, apiKey: "k" })
    .messages.stream(params())
    .finalMessage();
  assert.equal("usage" in strange, false);
});

test("the request options can change or drop the request for token counts", async () => {
  const { baseUrl, requests } = await provider(reply(okBody("ok")));
  const client = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" });
  await client.messages.stream(params({ stream_options: null })).finalMessage();
  assert.equal("stream_options" in requests[0].body, false);
  await client.messages.stream(params({ stream_options: { include_usage: false } })).finalMessage();
  assert.deepEqual(requests[1].body.stream_options, { include_usage: false });
});

test("the fallback's token counts are reported, not the failed provider's", async () => {
  const usage = (/** @type {number} */ n) =>
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: n, completion_tokens: n } })}\n\n`;
  // The first provider reports counts and then ends without a finish reason: a broken reply.
  const primary = await provider(reply(usage(99)));
  const fallback = await provider(reply(`${chunk("ok", "stop")}${usage(7)}data: [DONE]\n\n`));
  /** @type {import("../src/llm/types.js").ModelMessage | undefined} */
  let message;
  await quietly(async () => {
    message = await withFallback(primary.baseUrl, fallback.baseUrl).messages.stream(params()).finalMessage();
  });
  assert.deepEqual(message?.usage, { input_tokens: 7, output_tokens: 7 });

  // A fallback that reports none: the failed provider's counts must not stand in for them.
  const silent = await provider(reply(okBody("ok")));
  await quietly(async () => {
    message = await withFallback(primary.baseUrl, silent.baseUrl).messages.stream(params()).finalMessage();
  });
  assert.equal(message && "usage" in message, false);
});

// ---------------------------------------------------------------------------------------------
// The timeout is an idle timeout

test("a provider that sends headers and then nothing times out and goes to the fallback", async () => {
  const primary = await provider((res) => {
    sse(res);
    res.flushHeaders(); // 200 and headers, then silence
  });
  const fallback = await provider(reply(okBody("from fallback")));
  const started = Date.now();
  await quietly(async () => {
    const { deltas, servedBy } = await run(withFallback(primary.baseUrl, fallback.baseUrl, { timeoutMs: 150 }));
    assert.deepEqual(deltas, ["from fallback"]);
    assert.equal(servedBy, "fallback");
  });
  assert.ok(Date.now() - started < 2500);
  await within(primary.requests[0].closed, "the stalled connection to be closed");
});

test("a stalled stream without a fallback rejects with a timeout", async () => {
  const { baseUrl } = await provider((res) => {
    sse(res);
    res.flushHeaders();
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k", timeoutMs: 150 }).messages.stream(params());
  await assert.rejects(stream.finalMessage(), { name: "ModelProviderError", code: "timeout", provider: "primary" });
});

test("a stream that goes silent after some text rejects and does not switch providers", async () => {
  const primary = await provider((res) => {
    sse(res);
    res.write(chunk("Some words. "));
  });
  const fallback = await provider(reply(okBody("never")));
  const stream = withFallback(primary.baseUrl, fallback.baseUrl, { timeoutMs: 150 }).messages.stream(params());
  const deltas = collect(stream);
  await assert.rejects(stream.finalMessage(), { name: "ModelProviderError", code: "timeout" });
  assert.deepEqual(deltas, ["Some words. "]);
  assert.equal(fallback.requests.length, 0);
});

test("a stream that takes longer than the timeout in total but keeps sending completes", async () => {
  const { baseUrl } = await provider(async (res) => {
    sse(res);
    for (let index = 0; index < 8; index++) {
      res.write(chunk(`w${index} `));
      await sleep(100); // 800 ms in total, never silent for more than 100 ms
    }
    res.end(`${chunk("end", "stop")}data: [DONE]\n\n`);
  });
  const { deltas } = await run(createOpenAiCompatibleClient({ baseUrl, apiKey: "k", timeoutMs: 400 }));
  assert.equal(deltas.length, 9);
});

test("keep-alive comments without any data do not hold off the timeout", async () => {
  const primary = await provider(async (res) => {
    sse(res);
    // Bytes every 30 ms for a second, but never a word of the reply.
    for (let index = 0; index < 33 && !res.destroyed; index++) {
      res.write(": processing\n\n");
      await sleep(30);
    }
    res.end();
  });
  const fallback = await provider(reply(okBody("from fallback")));
  const started = Date.now();
  await quietly(async () => {
    const { deltas, servedBy } = await run(withFallback(primary.baseUrl, fallback.baseUrl, { timeoutMs: 150 }));
    assert.deepEqual(deltas, ["from fallback"]);
    assert.equal(servedBy, "fallback");
  });
  assert.ok(Date.now() - started < 800, "the comments kept the first provider alive");
});

test("an error event without an HTTP status as its code can go to the fallback", async () => {
  for (const code of [null, "", "overloaded", 0]) {
    const primary = await provider(reply(`data: ${JSON.stringify({ error: { code, message: "MARKER" } })}\n\n`));
    const fallback = await provider(reply(okBody("ok")));
    await quietly(async () => {
      const { servedBy } = await run(withFallback(primary.baseUrl, fallback.baseUrl));
      assert.equal(servedBy, "fallback", `code ${JSON.stringify(code)}`);
    });
  }
  // A real status keeps its meaning: 400 is a configuration error and must surface.
  const primary = await provider(reply(`data: ${JSON.stringify({ error: { code: 400 } })}\n\n`));
  const fallback = await provider(reply(okBody("ok")));
  const stream = withFallback(primary.baseUrl, fallback.baseUrl).messages.stream(params());
  await assert.rejects(stream.finalMessage(), { name: "ModelProviderError", status: 400 });
  assert.equal(fallback.requests.length, 0);
});

test("the first byte is also covered by the timeout", async () => {
  const { baseUrl } = await provider(async () => {
    await sleep(2000); // not even headers
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k", timeoutMs: 150 }).messages.stream(params());
  await assert.rejects(stream.finalMessage(), { name: "ModelProviderError", code: "timeout" });
});

// ---------------------------------------------------------------------------------------------
// Abort, connection and listener handling

test("an abort during the primary request never reaches the fallback", async () => {
  const primary = await provider(async () => {
    await sleep(2000);
  });
  const fallback = await provider(reply(okBody("never")));
  const stream = withFallback(primary.baseUrl, fallback.baseUrl).messages.stream(params());
  const deltas = collect(stream);
  while (primary.requests.length === 0) await sleep(5);
  stream.abort();
  await assert.rejects(stream.finalMessage(), { name: "APIUserAbortError" });
  await sleep(150);
  assert.equal(fallback.requests.length, 0);
  assert.deepEqual(deltas, []);
});

test("an abort that arrives while the primary request fails does not start the fallback", async () => {
  // A scripted fetch makes the order deterministic: the primary answers 503 although it was aborted.
  /** @type {string[]} */
  const fetched = [];
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://primary.invalid/v1",
    apiKey: "k",
    fallback: { baseUrl: "http://fallback.invalid/v1", apiKey: "k", model: "m" },
    fetch: async (url) => {
      fetched.push(String(url));
      await sleep(10);
      return new Response("{}", { status: 503 });
    },
  });
  await quietly(async () => {
    const stream = client.messages.stream(params());
    stream.abort();
    await assert.rejects(stream.finalMessage(), { name: "APIUserAbortError" });
    await sleep(50);
  });
  assert.deepEqual(fetched, ["http://primary.invalid/v1/chat/completions"]);
});

test("an abort during the fallback request rejects cleanly and closes the connection", async () => {
  const primary = await provider((res) => {
    res.writeHead(429).end("{}");
  });
  const fallback = await provider(async () => {
    await sleep(2000);
  });
  await quietly(async () => {
    const stream = withFallback(primary.baseUrl, fallback.baseUrl).messages.stream(params());
    const deltas = collect(stream);
    while (fallback.requests.length === 0) await sleep(5);
    stream.abort();
    await assert.rejects(stream.finalMessage(), { name: "APIUserAbortError" });
    await within(fallback.requests[0].closed, "the fallback connection to be closed");
    assert.deepEqual(deltas, []);
  });
});

test("[DONE] closes the connection even when the server keeps it open", async () => {
  const { baseUrl, requests } = await provider((res) => {
    sse(res);
    res.write(`${chunk("Done.", "stop")}data: [DONE]\n\n`); // no res.end()
  });
  const { message } = await run(createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }));
  assert.deepEqual(message.content, [{ type: "text", text: "Done." }]);
  await within(requests[0].closed, "the connection to be closed after [DONE]");
});

test("an abort closes the connection even when the server keeps it open", async () => {
  const { baseUrl, requests } = await provider((res) => {
    sse(res);
    res.write(chunk("Talking "));
  });
  const stream = createOpenAiCompatibleClient({ baseUrl, apiKey: "k" }).messages.stream(params());
  stream.on("text", () => stream.abort());
  await assert.rejects(stream.finalMessage(), { name: "APIUserAbortError" });
  await within(requests[0].closed, "the connection to be closed after the abort");
});

test("an error thrown by a text listener surfaces as itself, not as a provider error", async () => {
  const primary = await provider(reply(okBody("Hello")));
  const fallback = await provider(reply(okBody("never")));
  const stream = withFallback(primary.baseUrl, fallback.baseUrl).messages.stream(params());
  const failure = new Error("listener failed");
  stream.on("text", () => {
    throw failure;
  });
  await assert.rejects(stream.finalMessage(), (error) => error === failure);
  assert.equal(fallback.requests.length, 0);
});
