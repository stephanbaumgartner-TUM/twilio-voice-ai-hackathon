// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseShift, playLiveCall } from "../eval/live-call.js";
import { rateLimited } from "../eval/rate-limited.js";
import { debriefRequest, evaluateShift } from "../src/call/debrief.js";
import * as supervisor from "../src/characters/supervisor.js";
import { applyTurn, initialMood } from "../src/call/mood.js";

/**
 * A model client whose answers are scripted: an Error rejects the request before any text, a string is streamed.
 * @param {(string | Error)[]} answers
 */
function scripted(answers) {
  let calls = 0;
  const client = {
    messages: {
      stream() {
        const answer = answers[calls++];
        /** @type {((delta: string) => void)[]} */
        const listeners = [];
        const finished = (async () => {
          await new Promise((resolve) => setImmediate(resolve));
          if (answer instanceof Error) throw answer;
          for (const listener of listeners) listener(answer ?? "");
          return { content: [{ type: "text", text: answer ?? "" }], stop_reason: "end_turn" };
        })();
        finished.catch(() => {});
        return {
          /** @param {"text"} _event @param {(delta: string) => void} listener */
          on(_event, listener) {
            listeners.push(listener);
            return this;
          },
          abort() {},
          finalMessage: () => finished,
        };
      },
    },
  };
  return { client: /** @type {any} */ (client), calls: () => calls };
}

const status = (/** @type {number} */ code) => Object.assign(new Error(`status ${code}`), { status: code });

test("a request refused with 429 before its first token is tried again", async () => {
  const inner = scripted([status(429), "Hello."]);
  const { client, requests } = rateLimited(inner.client, { minIntervalMs: 0, retryBudgetMs: 60_000 });
  /** @type {string[]} */
  const deltas = [];
  const stream = client.messages.stream(/** @type {any} */ ({}));
  stream.on("text", (delta) => deltas.push(delta));
  // The first retry waits five seconds; let the test clock run instead of waiting.
  const message = await stream.finalMessage();
  assert.equal(message.content[0]?.type === "text" && message.content[0].text, "Hello.");
  assert.deepEqual(deltas, ["Hello."]);
  assert.deepEqual(requests, { count: 2, retries: 1 });
});

test("other errors, and a 429 without retry budget, fail at once", async () => {
  const bad = rateLimited(scripted([status(400)]).client, { minIntervalMs: 0, retryBudgetMs: 60_000 });
  await assert.rejects(bad.client.messages.stream(/** @type {any} */ ({})).finalMessage(), /status 400/);
  const noBudget = rateLimited(scripted([status(429)]).client, { minIntervalMs: 0, retryBudgetMs: 0 });
  await assert.rejects(noBudget.client.messages.stream(/** @type {any} */ ({})).finalMessage(), /status 429/);
});

test("the live run reads outcome and mood curve from the debrief request the server sends", () => {
  const text = debriefRequest(
    evaluateShift(
      [["apology", "restated_problem"], ["ownership"], ["concrete_step"]].reduce((state, signals) => applyTurn(state, signals), initialMood(7)),
      "resolved",
    ),
  );
  assert.deepEqual(parseShift(text), { outcome: "resolved", moodCurve: [7, 5, 3, 1] });
});

test("the live run records a whisper tip after the reply it followed and lets the caller model hear it", async () => {
  const callerPrompt = "You are a test caller.";
  /** @type {string[]} */
  const callerHeard = [];
  /** @param {unknown} system */
  const systemText = (system) => (typeof system === "string" ? system : JSON.stringify(system));
  const client = {
    messages: {
      /** @param {{ system?: unknown, messages: { role: string, content: unknown }[] }} params */
      stream(params) {
        const system = systemText(params.system);
        const last = params.messages.at(-1);
        let text = "[signals: none]\nHm.";
        if (system.includes(callerPrompt)) {
          callerHeard.push(String(last?.content));
          text = "Please wait.";
        } else if (system === systemText(supervisor.SYSTEM_PROMPT)) text = "That was slow. Call again.";
        /** @type {((delta: string) => void)[]} */
        const listeners = [];
        const finished = (async () => {
          await new Promise((resolve) => setImmediate(resolve));
          for (const listener of listeners) listener(text);
          return { content: [{ type: "text", text }], stop_reason: "end_turn" };
        })();
        finished.catch(() => {});
        return {
          /** @param {"text"} _event @param {(delta: string) => void} listener */
          on(_event, listener) {
            listeners.push(listener);
            return this;
          },
          abort() {},
          finalMessage: () => finished,
        };
      },
    },
  };
  const result = await playLiveCall({ caller: { id: "test", prompt: callerPrompt }, client: /** @type {any} */ (client), model: "m", setTag: () => {} });
  const texts = result.utterances.map((u) => u.text);
  const tip = texts.findIndex((text) => text.startsWith("Psst. "));
  assert.ok(tip > 0, "the tip is in the transcript");
  assert.equal(result.utterances[tip]?.speaker, "supervisor");
  assert.equal(texts[tip - 1], "Hm.", "right after the customer's reply");
  assert.equal(result.utterances[tip + 1]?.speaker, "caller", "before the caller's next line");
  assert.ok(callerHeard.some((heard) => heard.includes("Your shift lead whispers: Psst. ")), "the caller model hears the tip");
});
