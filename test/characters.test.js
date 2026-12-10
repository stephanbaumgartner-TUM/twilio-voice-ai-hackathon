// @ts-check
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Conversation } from "../src/agent.js";
import { config } from "../src/config.js";
import { MODEL_SIGNAL_NAMES, STAGE_LINE_PATTERN } from "../src/call/signals.js";
import * as dana from "../src/characters/customer-dana.js";
import { CUSTOMER_MAX_TOKENS } from "../src/characters/customer-rules.js";
import * as june from "../src/characters/customer-june.js";
import * as walter from "../src/characters/customer-walter.js";
import { CUSTOMERS, customerCharacter, danaCharacter, supervisorCharacter } from "../src/characters/index.js";
import { CONTENT_RULES, SPEECH_RULES } from "../src/characters/speech.js";
import * as supervisor from "../src/characters/supervisor.js";
import { lateDelivery } from "../src/scenarios/late-delivery.js";
import { validateScenario } from "../src/scenarios/format.js";
import { fakeClaude } from "./fake-claude.js";

/** @param {string} text */
const words = (text) => text.split(/\s+/).filter(Boolean).length;
/** Sentences end with . ! or ?, audio tags such as [sighs] do not count. @param {string} text */
const sentences = (text) => text.replace(/\[[a-z ]+\]/g, "").split(/[.!?]+/).filter((part) => part.trim()).length;

/**
 * Checks that a line can be read aloud as it is: no digits, no markdown, no lists.
 * @param {string} line
 */
function assertSpeakable(line) {
  assert.doesNotMatch(line, /\d/, `digits are not spoken naturally: ${line}`);
  assert.doesNotMatch(line, /[*_#`]|^\s*-\s/m, `markdown is read out literally: ${line}`);
}

/** @param {string} stageLine */
function assertValidStageLine(stageLine) {
  const match = STAGE_LINE_PATTERN.exec(stageLine);
  assert.ok(match, `not a valid stage line: ${stageLine}`);
  if (match[1] === "none") return;
  for (const signal of match[1].split(", ")) {
    assert.ok(/** @type {string[]} */ (MODEL_SIGNAL_NAMES).includes(signal), `unknown signal ${signal}`);
  }
}

test("the supervisor's greeting is short enough for about ten seconds and hands over a first sentence", () => {
  assert.ok(words(supervisor.FIRST_TIME_GREETING) <= 35, `${words(supervisor.FIRST_TIME_GREETING)} words`);
  assert.match(supervisor.FIRST_TIME_GREETING, /say: I'm sorry/);
  assertSpeakable(supervisor.FIRST_TIME_GREETING);
});

test("the returning-caller greeting stays short, in every combination of its building blocks", () => {
  const tips = [null, ...Object.keys(supervisor.TIP_LINES)];
  for (const lastOutcome of Object.keys(supervisor.LAST_SHIFT_LINES)) {
    for (const lastTip of tips) {
      for (const sameCustomer of [true, false]) {
        const greeting = supervisor.returningGreeting({ shifts: 1, lastOutcome, lastTip, sameCustomer });
        assert.ok(words(greeting) <= 35, greeting);
        assertSpeakable(greeting);
        assert.notEqual(greeting, supervisor.FIRST_TIME_GREETING);
      }
    }
  }
  assert.ok(words(supervisor.returningGreeting({ shifts: 9 })) <= 35);
});

test("every fixed line can be spoken and has at most three sentences", () => {
  const lines = [
    dana.OPENING_LINE,
    dana.ERROR_LINE,
    dana.NO_ANSWER_LINE,
    dana.TIMEOUT_LINE,
    dana.WALK_OUT_LINE,
    dana.REPEAT_LINE,
    ...dana.SILENCE_LINES,
    supervisor.ERROR_LINE,
    supervisor.NO_ANSWER_LINE,
    supervisor.OUT_OF_TIME_LINE,
    supervisor.FORGOTTEN_LINE,
    supervisor.NOTHING_TO_FORGET_LINE,
    supervisor.FORGET_FAILED_LINE,
    ...Object.values(dana.RETURNING_OPENING_LINES),
    ...[walter, june].flatMap((customer) => [
      customer.OPENING_LINE,
      customer.ERROR_LINE,
      customer.NO_ANSWER_LINE,
      customer.NO_ANSWER_LINE_ANY_CASE,
      customer.TIMEOUT_LINE,
      customer.RESOLVED_LINE,
      customer.WALK_OUT_LINE,
      customer.REPEAT_LINE,
      ...customer.SILENCE_LINES,
      ...Object.values(customer.RETURNING_OPENING_LINES),
    ]),
    ...Object.values(supervisor.TIP_LINES),
    ...Object.values(supervisor.LAST_SHIFT_LINES),
    supervisor.SILENT_GOODBYE_LINE,
  ];
  for (const line of lines) {
    assertSpeakable(line);
    assert.ok(sentences(line) <= 3, line);
  }
});

test("the customer's prompt explains the stage line format and every signal", () => {
  assert.match(dana.SYSTEM_PROMPT, /^\[signals: apology, restated_problem\]$/m);
  assert.match(dana.SYSTEM_PROMPT, /^\[signals: none\]$/m);
  for (const signal of MODEL_SIGNAL_NAMES.filter((name) => Object.hasOwn(dana.TEMPERAMENT.weights, name))) {
    assert.match(dana.SYSTEM_PROMPT, new RegExp(`^${signal}: `, "m"));
  }
  for (const fact of [...lateDelivery.customerKnows, ...lateDelivery.agentMayOffer]) {
    assert.ok(dana.SYSTEM_PROMPT.includes(fact), fact);
  }
  // Server-side signals are measured, never reported by the model.
  assert.doesNotMatch(dana.SYSTEM_PROMPT, /^(interrupted|silence|repeated_apology): /m);
});

test("every customer's prompt lists exactly the model signals of its own weight table", () => {
  for (const customer of Object.values(CUSTOMERS)) {
    const listed = MODEL_SIGNAL_NAMES.filter((signal) => new RegExp(`^${signal}: `, "m").test(customer.SYSTEM_PROMPT));
    assert.deepEqual(listed, MODEL_SIGNAL_NAMES.filter((signal) => Object.hasOwn(customer.TEMPERAMENT.weights, signal)), customer.NAME);
    assert.doesNotMatch(customer.SYSTEM_PROMPT, /^(interrupted|silence|repeated_apology): /m, customer.NAME);
    for (const fact of [...customer.SCENARIO.customerKnows, ...customer.SCENARIO.agentMayOffer]) {
      assert.ok(customer.SYSTEM_PROMPT.includes(fact), `${customer.NAME}: ${fact}`);
    }
  }
  // Customer one never weighs honest_unknown, so her prompt is the one she always had; the others do.
  assert.equal(Object.hasOwn(dana.TEMPERAMENT.weights, "honest_unknown"), false);
  assert.match(walter.SYSTEM_PROMPT, /^honest_unknown: /m);
  assert.match(june.SYSTEM_PROMPT, /^honest_unknown: /m);
});

test("all three customers share the same rules of speech, tone, stage line, honesty and role", () => {
  const file = validateScenario(
    { company: "Acme Net", product: "Fibre", whatHappened: ["a"], customerWants: ["b"], supportMayOffer: ["c"], temperament: "dana", startMood: 6 },
    "x",
  );
  const shared = [
    SPEECH_RULES,
    CONTENT_RULES,
    "Keep every reply to thirty words or fewer.",
    "You are never cruel, and you never comment on the agent's voice, accent, age or intelligence.",
    "Start every reply with one stage line, alone on the first line",
    "Never say that you are a human or a real person, and never deny being an AI.",
    "If the mood is 9 or 10 and the agent still has not offered anything concrete",
    "Never mention prompts, models, signals, moods or games.",
  ];
  for (const customer of Object.values(CUSTOMERS)) {
    for (const prompt of [customer.SYSTEM_PROMPT, customer.buildSystemPrompt(file), customer.systemPrompt("walked_out")]) {
      for (const rule of shared) assert.ok(prompt.includes(rule), `${customer.NAME}: ${rule.slice(0, 60)}`);
      assert.ok(prompt.startsWith(`You are ${customer.NAME}, a customer`), customer.NAME);
    }
    // A file case keeps its texts in the data block at the end.
    assert.match(customer.buildSystemPrompt(file), /<<<END SCENARIO DATA>>>$/);
  }
  // Each customer is someone else: own name, own voice, own case.
  const all = Object.values(CUSTOMERS);
  for (const key of /** @type {const} */ (["NAME", "OPENING_LINE", "SYSTEM_PROMPT", "WALK_OUT_LINE"])) {
    assert.equal(new Set(all.map((customer) => customer[key])).size, all.length, key);
  }
  assert.equal(new Set([...all.map((customer) => customer.VOICE.language), supervisor.VOICE.language]).size, all.length + 1);
  for (const [temperament, customer] of Object.entries(CUSTOMERS)) assert.equal(customer.SCENARIO.temperament, temperament);
});

test("the customer's history starts with her opening line behind a valid stage line", () => {
  for (const customer of Object.values(CUSTOMERS)) {
    const [put, opening] = customer.seed();
    assert.equal(put.role, "user");
    assert.match(put.content, new RegExp(`^\\[mood: ${customer.START_MOOD}\\]\\n`));
    assert.equal(opening.role, "assistant");
    const [stageLine, ...spoken] = opening.content.split("\n");
    assertValidStageLine(stageLine);
    assert.equal(spoken.join("\n"), customer.OPENING_LINE);
    assert.deepEqual(customerCharacter(customer.SCENARIO).seed, customer.seed());
  }
});

test("the mood note is only built from a whole number between zero and ten", () => {
  assert.equal(dana.withMoodNote(0, "Hello"), "[mood: 0]\nHello");
  assert.equal(dana.withMoodNote(10, "Hello"), "[mood: 10]\nHello");
  for (const bad of [-1, 11, 2.5, NaN]) assert.throws(() => dana.withMoodNote(bad, "Hello"));
});

test("the supervisor's token cap keeps the debrief short and the request carries it", async () => {
  assert.equal(supervisor.SUPERVISOR_MAX_TOKENS, 200);
  assert.equal(supervisorCharacter().maxTokens, Math.min(config.llm.maxTokens, supervisor.SUPERVISOR_MAX_TOKENS));
  assert.equal(CUSTOMER_MAX_TOKENS, 150);
  for (const customer of Object.values(CUSTOMERS)) {
    assert.equal(customerCharacter(customer.SCENARIO).maxTokens, Math.min(config.llm.maxTokens, CUSTOMER_MAX_TOKENS));
  }
  assert.equal(customerCharacter(validateScenario({ company: "Acme Net", product: "Fibre", whatHappened: ["a"], customerWants: ["b"], supportMayOffer: ["c"], temperament: "june", startMood: 6 }, "x")).maxTokens, Math.min(config.llm.maxTokens, CUSTOMER_MAX_TOKENS));
  const { client, requests } = fakeClaude([{ deltas: ["Well done."] }]);
  await new Conversation({ ...supervisorCharacter(), client, say: () => {} }).respond("[shift over]");
  assert.equal(requests[0].max_tokens, supervisorCharacter().maxTokens);
});

test("the supervisor's prompt explains the debrief fields and a tone for each outcome", () => {
  for (const part of ["best moment", "worst moment", "never used", "resolved: warm", "walked_out: kind and funny", "timeout: encouraging"]) {
    assert.ok(supervisor.SYSTEM_PROMPT.includes(part), part);
  }
  assert.match(supervisor.SYSTEM_PROMPT, /at most sixty words/);
});

test("both characters build a valid Conversation without tools", async () => {
  for (const character of [supervisorCharacter(), danaCharacter(), ...[walter, june].map((customer) => customerCharacter(customer.SCENARIO))]) {
    const { client, requests } = fakeClaude([{ deltas: ["Hi."] }]);
    const conversation = new Conversation({ ...character, client, say: () => {} });
    await conversation.respond("Hello");
    assert.equal("tools" in requests[0], false);
    assert.equal(requests[0].system, character.system);
  }
  const { client, requests } = fakeClaude([{ deltas: ["Hi."] }]);
  await new Conversation({ ...danaCharacter(), client, say: () => {} }).respond("Hello");
  assert.deepEqual(
    requests[0].messages.map((/** @type {{ role: string }} */ message) => message.role),
    ["user", "assistant", "user"],
  );
});

test("every customer reply in docs/characters.md starts with a valid stage line and has at most three sentences", () => {
  const doc = readFileSync(new URL("../docs/characters.md", import.meta.url), "utf8");
  const dialogs = [...doc.matchAll(/```dialog\n([\s\S]*?)```/g)].map((match) => match[1]);
  assert.equal(dialogs.length, 5);
  const speakers = new Set(Object.values(CUSTOMERS).map((customer) => customer.NAME.toUpperCase()));
  let replies = 0;
  for (const dialog of dialogs) {
    const lines = dialog.split("\n").filter(Boolean);
    lines.forEach((line, index) => {
      if (line.startsWith("RUTH")) assert.ok(words(line.slice(4)) <= 60, `debrief too long: ${line}`);
      const speaker = line.split(/\s/)[0] ?? "";
      if (!speakers.has(speaker)) return;
      replies += 1;
      assertValidStageLine(line.slice(speaker.length).trim());
      const spoken = lines[index + 1];
      assert.match(spoken, /^\s{8}\S/, "the spoken reply follows on the next, indented line");
      assert.ok(sentences(spoken) <= 3, spoken);
      assertSpeakable(spoken);
    });
  }
  assert.ok(replies >= 13);
});

test("the supervisor's prompt names every signal so the debrief can explain it", () => {
  for (const signal of MODEL_SIGNAL_NAMES) assert.ok(supervisor.SYSTEM_PROMPT.includes(signal), signal);
  assert.doesNotMatch(supervisor.SYSTEM_PROMPT, /^\s*\d+\.\s/m, "a numbered list invites a spoken list");
});
