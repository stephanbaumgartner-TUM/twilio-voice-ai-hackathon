// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { Conversation } from "../src/agent.js";
import { supervisorCharacter } from "../src/characters/index.js";
import { ERROR_LINE, NO_ANSWER_LINE } from "../src/characters/supervisor.js";
import { runTool, toolDefinitions } from "../src/tools/index.js";
import { fakeClaude, until } from "./fake-claude.js";
import { captureLogs } from "./capture-logs.js";

/**
 * @param {import("./fake-claude.js").Step[]} script
 * @param {Partial<ConstructorParameters<typeof Conversation>[0]>} [options]
 */
function startCall(script, options) {
  const { client, requests } = fakeClaude(script);
  /** @type {{ token: string, last: boolean }[]} */
  const spoken = [];
  const conversation = new Conversation({
    ...supervisorCharacter(),
    client,
    say: (token, last) => spoken.push({ token, last }),
    ...options,
  });
  const spokenText = () => spoken.map(({ token }) => token).join("");
  return { conversation, requests, spoken, spokenText };
}

/** @param {{ role: string }[]} messages */
const roles = (messages) => messages.map((message) => message.role);

test("streams the reply token by token and then ends it", async () => {
  const { conversation, requests, spoken } = startCall([{ deltas: ["Hello ", "there."] }]);

  await conversation.respond("Hi");

  assert.deepEqual(spoken, [
    { token: "Hello ", last: false },
    { token: "there.", last: false },
    { token: "", last: true },
  ]);
  assert.deepEqual(requests[0].messages, [{ role: "user", content: "Hi" }]);
  assert.deepEqual(conversation.messages.at(-1), {
    role: "assistant",
    content: [{ type: "text", text: "Hello there." }],
  });
});

test("runs every tool call and returns all results in one user message", async (t) => {
  captureLogs(t);
  const { conversation, requests, spokenText } = startCall([
    {
      deltas: ["One moment."],
      toolUses: [
        { id: "toolu_1", name: "get_current_time", input: { timezone: "Europe/Berlin" } },
        { id: "toolu_2", name: "get_current_time", input: { timezone: "Not/AZone" } },
        { id: "toolu_3", name: "no_such_tool", input: {} },
      ],
    },
    { deltas: ["It is ", "noon."] },
  ], { tools: toolDefinitions, runTool });

  await conversation.respond("What time is it in Berlin?");

  assert.equal(spokenText(), "One moment. It is noon.");
  const followUp = requests[1].messages;
  assert.deepEqual(roles(followUp), ["user", "assistant", "user"]);
  const results = followUp[2].content;
  assert.deepEqual(
    results.map((/** @type {any} */ result) => [result.type, result.tool_use_id, result.is_error ?? false]),
    [
      ["tool_result", "toolu_1", false],
      ["tool_result", "toolu_2", true],
      ["tool_result", "toolu_3", true],
    ],
  );
  assert.match(results[0].content, /\d{4}/);
  assert.deepEqual(roles(conversation.messages), ["user", "assistant", "user", "assistant"]);
});

test("an interruption during generation keeps only what the caller heard", async () => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { conversation, requests, spoken } = startCall([
    { deltas: ["Life is ", "a complex ", "set of things."], gate },
    { deltas: ["Sure."] },
  ]);

  const reply = conversation.respond("Tell me about life");
  await until(() => spoken.length === 3);
  conversation.interrupt("Life is a complex");
  await reply;
  release();

  assert.deepEqual(spoken.at(-1), { token: "", last: true });
  assert.deepEqual(conversation.messages, [
    { role: "user", content: "Tell me about life" },
    { role: "assistant", content: "Life is a complex" },
  ]);

  await conversation.respond("Shorter please");
  assert.deepEqual(roles(requests[1].messages), ["user", "assistant", "user"]);
});

test("an interruption after generation shortens the stored reply", async () => {
  const { conversation } = startCall([{ deltas: ["First sentence. ", "Second sentence."] }]);
  await conversation.respond("Go on");

  conversation.interrupt("First sentence.");

  assert.deepEqual(conversation.messages.at(-1), { role: "assistant", content: "First sentence." });
});

test("an interruption that cannot be located leaves the reply as it is", async () => {
  const { conversation } = startCall([{ deltas: ["It costs 20 dollars."] }]);
  await conversation.respond("How much?");
  const before = structuredClone(conversation.messages);

  conversation.interrupt("It costs twenty");

  assert.deepEqual(conversation.messages, before);
});

test("a prompt that arrives while a tool runs waits for the tool result and joins it", async () => {
  /** @type {(result: { content: string }) => void} */
  let finishTool = () => {};
  /** @type {Promise<{ content: string }>} */
  const toolResult = new Promise((resolve) => (finishTool = resolve));
  let toolStarted = false;
  const { conversation, requests } = startCall(
    [
      { deltas: ["Let me check."], toolUses: [{ id: "toolu_1", name: "slow_lookup", input: {} }] },
      { deltas: ["Never mind then."] },
    ],
    {
      runTool: () => {
        toolStarted = true;
        return toolResult;
      },
    },
  );

  const first = conversation.respond("Look it up");
  await until(() => toolStarted);
  const second = conversation.respond("Actually, never mind");
  finishTool({ content: "42" });
  await Promise.all([first, second]);

  assert.equal(requests.length, 2);
  const messages = requests[1].messages;
  assert.deepEqual(roles(messages), ["user", "assistant", "user"]);
  assert.deepEqual(
    messages[2].content.map((/** @type {any} */ block) => block.type),
    ["tool_result", "text"],
  );
  assert.equal(messages[2].content[1].text, "Actually, never mind");
});

test("a newer prompt replaces a reply that is still being generated", async () => {
  const gate = new Promise(() => {});
  const { conversation, requests, spokenText } = startCall([
    { deltas: ["The long answer is"], gate },
    { deltas: ["Short answer."] },
  ]);

  const first = conversation.respond("Explain everything");
  await until(() => spokenText() === "The long answer is");
  await Promise.all([first, conversation.respond("Just the short version")]);

  assert.deepEqual(requests[1].messages, [
    { role: "user", content: "Explain everything" },
    { role: "assistant", content: "The long answer is" },
    { role: "user", content: "Just the short version" },
  ]);
  assert.equal(spokenText(), "The long answer isShort answer.");
});

test("a failed model request is spoken as an apology and the call goes on", async (t) => {
  captureLogs(t);
  const { conversation, requests, spokenText } = startCall([
    { error: new Error("overloaded") },
    { deltas: ["Here you go."] },
  ]);

  await conversation.respond("Hello?");
  assert.equal(spokenText(), ERROR_LINE);

  await conversation.respond("Hello again");
  assert.deepEqual(roles(requests[1].messages), ["user", "assistant", "user"]);
});

test("a refusal is spoken as a polite decline", async () => {
  const { conversation, spokenText } = startCall([{ stopReason: "refusal" }]);

  await conversation.respond("Do something you won't do");

  assert.equal(spokenText(), NO_ANSWER_LINE);
  assert.deepEqual(conversation.messages.at(-1), { role: "assistant", content: NO_ANSWER_LINE });
});

test("a tool call cut off by the token limit is not kept in the history", async () => {
  const { conversation } = startCall([
    {
      deltas: ["Checking."],
      toolUses: [{ id: "toolu_1", name: "get_current_time", input: {} }],
      stopReason: "max_tokens",
    },
  ]);

  await conversation.respond("What time is it?");

  assert.deepEqual(conversation.messages.at(-1), { role: "assistant", content: "Checking." });
});

const lines = { error: "Oops.", noAnswer: "No comment." };
const base = { model: "test-model", maxTokens: 123, lines };

test("two conversations with different system prompts do not affect each other", async () => {
  const a = fakeClaude([{ deltas: ["A1."] }, { deltas: ["A2."] }]);
  const b = fakeClaude([{ deltas: ["B1."] }]);
  const say = () => {};
  const first = new Conversation({ ...base, client: a.client, say, system: "You are Alice." });
  const second = new Conversation({ ...base, client: b.client, say, system: "You are Bob." });

  await first.respond("hello from one");
  await second.respond("hello from two");
  await first.respond("again one");

  assert.equal(a.requests[0].system, "You are Alice.");
  assert.equal(a.requests[1].system, "You are Alice.");
  assert.equal(b.requests[0].system, "You are Bob.");
  assert.deepEqual(b.requests[0].messages, [{ role: "user", content: "hello from two" }]);
  assert.equal(a.requests[1].messages.length, 3);
  assert.equal(second.messages.length, 2);
});

test("the request carries model, system, max_tokens and request options, and no tools by default", async () => {
  const { client, requests } = fakeClaude([{ deltas: ["Hi."] }]);
  const conversation = new Conversation({
    ...base,
    client,
    say: () => {},
    system: "Be brief.",
    requestOptions: { temperature: 0.5, metadata: { tag: "x" } },
  });

  await conversation.respond("Hello");

  const { messages, ...request } = requests[0];
  assert.deepEqual(request, {
    temperature: 0.5,
    metadata: { tag: "x" },
    model: "test-model",
    max_tokens: 123,
    system: "Be brief.",
  });
  assert.equal("tools" in request, false);
  assert.deepEqual(messages, [{ role: "user", content: "Hello" }]);
});

test("tools are sent when given, and runTool is required for them", async () => {
  const tools = toolDefinitions;
  assert.throws(
    () => new Conversation({ ...base, client: fakeClaude([]).client, say: () => {}, system: "s", tools }),
    /runTool/,
  );
  const { client, requests } = fakeClaude([{ deltas: ["Hi."] }]);
  const conversation = new Conversation({
    ...base,
    client,
    say: () => {},
    system: "s",
    tools,
    runTool: async () => ({ content: "" }),
  });
  await conversation.respond("Hello");
  assert.deepEqual(requests[0].tools, tools);
});

test("the spoken fallback lines come from the constructor", async (t) => {
  captureLogs(t);
  const { client } = fakeClaude([{ error: new Error("down") }, { stopReason: "refusal" }]);
  /** @type {string[]} */
  const tokens = [];
  const conversation = new Conversation({ ...base, client, system: "s", say: (token) => tokens.push(token) });

  await conversation.respond("one");
  await conversation.respond("two");

  assert.deepEqual(tokens.filter(Boolean), ["Oops.", "No comment."]);
});

test("a seed that ends with a user message joins the caller's first prompt", async () => {
  const { client, requests } = fakeClaude([{ deltas: ["Go."] }]);
  const conversation = new Conversation({
    ...base,
    client,
    say: () => {},
    system: "s",
    seed: [{ role: "user", content: "Context." }],
  });
  assert.deepEqual(conversation.messages, [{ role: "user", content: "Context." }]);

  await conversation.respond("Hi");

  assert.deepEqual(requests[0].messages, [
    {
      role: "user",
      content: [
        { type: "text", text: "Context." },
        { type: "text", text: "Hi" },
      ],
    },
  ]);
  assert.deepEqual(roles(conversation.messages), ["user", "assistant"]);
});

test("a seed that ends with an assistant message is followed by a new user message", async () => {
  const { client, requests } = fakeClaude([{ deltas: ["Fine."] }]);
  /** @type {{ role: "user" | "assistant", content: string }[]} */
  const seed = [
    { role: "user", content: "Start." },
    { role: "assistant", content: "Welcome." },
  ];
  const conversation = new Conversation({ ...base, client, say: () => {}, system: "s", seed });

  await conversation.respond("Hi");

  assert.deepEqual(requests[0].messages, [...seed, { role: "user", content: "Hi" }]);
  assert.deepEqual(roles(conversation.messages), ["user", "assistant", "user", "assistant"]);
  assert.equal(seed.length, 2);
});

test("an invalid seed throws", () => {
  /** @param {any} seed */
  const build = (seed) => () => new Conversation({ ...base, client: fakeClaude([]).client, say: () => {}, system: "s", seed });
  assert.throws(build([{ role: "assistant", content: "First." }]), /start with "user"/);
  assert.throws(
    build([
      { role: "user", content: "a" },
      { role: "user", content: "b" },
    ]),
    /alternate/,
  );
  assert.throws(build([{ role: "user", content: "" }]), /content/);
  assert.throws(build([{ role: "user", content: [{ type: "text", text: "x" }] }]), /content/);
  assert.throws(build("nope"), /array/);
});

test("an interruption never edits a seeded message", async () => {
  const seed = /** @type {const} */ ([
    { role: "user", content: "The call begins." },
    { role: "assistant", content: "Hello, I have a problem with my order." },
  ]);
  const { conversation, requests } = startCall([{ deltas: ["I see."] }], { seed: [...seed] });

  conversation.interrupt("");
  conversation.interrupt("Hello, I have");
  assert.deepEqual(conversation.messages, seed);

  await conversation.respond("Tell me more");
  assert.deepEqual(roles(requests[0].messages), ["user", "assistant", "user"]);
  assert.equal(requests[0].messages[1].content, "Hello, I have a problem with my order.");
});

test("requestOptions cannot set the fields the conversation owns", () => {
  for (const field of ["model", "max_tokens", "system", "messages", "tools", "stream", "n"]) {
    assert.throws(
      () => startCall([], { requestOptions: { [field]: "smuggled" } }),
      new RegExp(`requestOptions must not set ${field}`),
    );
  }
});

test("the constructor rejects settings every request would fail on", () => {
  assert.throws(() => startCall([], { maxTokens: 1.5 }), /whole number/);
  assert.throws(() => startCall([], { lines: { error: " ", noAnswer: "Sorry." } }), /spoken lines/);
  assert.throws(() => startCall([], { tools: /** @type {any} */ (null) }), /tools must be an array/);
});
