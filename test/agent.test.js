// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { Conversation } from "../src/agent.js";
import { ERROR_REPLY, NO_ANSWER_REPLY } from "../src/persona.js";
import { fakeClaude, until } from "./fake-claude.js";

/**
 * @param {import("./fake-claude.js").Step[]} script
 * @param {Partial<ConstructorParameters<typeof Conversation>[0]>} [options]
 */
function startCall(script, options) {
  const { client, requests } = fakeClaude(script);
  /** @type {{ token: string, last: boolean }[]} */
  const spoken = [];
  const conversation = new Conversation({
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

test("runs every tool call and returns all results in one user message", async () => {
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
  ]);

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
  t.mock.method(console, "error", () => {});
  const { conversation, requests, spokenText } = startCall([
    { error: new Error("overloaded") },
    { deltas: ["Here you go."] },
  ]);

  await conversation.respond("Hello?");
  assert.equal(spokenText(), ERROR_REPLY);

  await conversation.respond("Hello again");
  assert.deepEqual(roles(requests[1].messages), ["user", "assistant", "user"]);
});

test("a refusal is spoken as a polite decline", async () => {
  const { conversation, spokenText } = startCall([{ stopReason: "refusal" }]);

  await conversation.respond("Do something you won't do");

  assert.equal(spokenText(), NO_ANSWER_REPLY);
  assert.deepEqual(conversation.messages.at(-1), { role: "assistant", content: NO_ANSWER_REPLY });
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
