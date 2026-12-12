// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { CallSession } from "../src/call/session.js";
import * as dana from "../src/characters/customer-dana.js";
import * as supervisor from "../src/characters/supervisor.js";
import { lateDelivery } from "../src/scenarios/late-delivery.js";
import { bandCode } from "../src/voices.js";
import { captureLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

const reply = (/** @type {string} */ signals, /** @type {string} */ spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });
/** A reply without a stage line: the mood stays where it is. */
const flat = (/** @type {string} */ spoken) => ({ deltas: [spoken] });

/**
 * A session on Dana's case with a given start mood. Returns the `lang` of every utterance, in order.
 *
 * @param {import("node:test").TestContext} t
 * @param {number} startMood
 * @param {Parameters<typeof fakeClaude>[0]} script
 */
function play(t, startMood, script) {
  captureLogs(t);
  /** @type {Record<string, any>[]} */
  const sent = [];
  const { client } = fakeClaude(script);
  const session = new CallSession({
    client,
    send: (message) => sent.push(message),
    closingDelayMs: () => 0,
    silenceMs: 0,
    scenario: { ...lateDelivery, startMood },
  });
  t.after(() => session.close());
  session.start();
  const langs = () => sent.filter((message) => message.type === "text" && message.lang).map((message) => message.lang);
  return { session, langs };
}

test("the same reply is spoken in the band of the server's mood: high heated, middle neutral, low calm", async (t) => {
  /** @type {string[]} */
  const heard = [];
  for (const startMood of [9, 5, 1]) {
    const { session, langs } = play(t, startMood, [flat("Well.")]);
    await session.onPrompt("Hello.");
    heard.push(/** @type {string} */ (langs().at(-1)));
  }
  assert.deepEqual(heard, [bandCode("en-US", "heated"), "en-US", bandCode("en-US", "calm")]);
  assert.deepEqual(heard, ["en-NZ", "en-US", "en-ZA"]);
});

test("her opening line is already spoken in the band of her start mood", (t) => {
  assert.deepEqual(play(t, 9, []).langs(), ["en-NZ"]);
  assert.deepEqual(play(t, 5, []).langs(), ["en-US"]);
  assert.deepEqual(play(t, 1, []).langs(), ["en-ZA"]);
});

test("the voice follows the mood while the call goes on: heated, neutral, then calm", async (t) => {
  const { session, langs } = play(t, 7, [
    reply("apology, restated_problem", "Okay. So you know."),
    reply("empathy, concrete_next_step", "Fine."),
    reply("empathy, honest_unknown", "Thanks."),
  ]);
  await session.onPrompt("one");
  await session.onPrompt("two");
  await session.onPrompt("three");
  // The opening line at mood seven, then the replies at mood five, four and three.
  assert.deepEqual(langs(), ["en-NZ", "en-US", "en-US", "en-ZA"]);
  assert.equal(dana.VOICE.language, "en-US", "her own code is the neutral band");
});

test("the supervisor's code is not one of the customer's band codes", () => {
  for (const code of ["en-US", "en-AU", "en-IN"]) {
    assert.notEqual(bandCode(code, "heated"), supervisor.VOICE.language);
    assert.notEqual(bandCode(code, "calm"), supervisor.VOICE.language);
  }
});
