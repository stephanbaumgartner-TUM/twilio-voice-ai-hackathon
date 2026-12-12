// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { isProviderHiccup, parseShift, playLiveCall } from "../eval/live-call.js";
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

/** @param {unknown} system */
const systemText = (system) => (typeof system === "string" ? system : JSON.stringify(system));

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

test("isProviderHiccup: only a cut stream, a timeout or a lost connection is worth a retry", () => {
  for (const code of ["protocol", "timeout", "network"]) assert.equal(isProviderHiccup(Object.assign(new Error(code), { code })), true);
  assert.equal(isProviderHiccup(status(429)), false);
  assert.equal(isProviderHiccup(Object.assign(new Error("quota"), { code: "rate_limited" })), false);
  assert.equal(isProviderHiccup(undefined), false);
});

test("playLiveCall: a caller request that ends early is asked once more and the call goes on", async () => {
  const callerPrompt = "You are the test caller.";
  let callerRequests = 0;
  let failed = false;
  const client = {
    messages: {
      /** @param {{ system?: unknown }} params */
      stream(params) {
        const system = systemText(params.system);
        const isCaller = system.includes(callerPrompt);
        if (isCaller) callerRequests++;
        const fail = isCaller && !failed;
        if (fail) failed = true;
        const text = isCaller ? "Please wait." : system === systemText(supervisor.SYSTEM_PROMPT) ? "That was slow. Call again." : "[signals: none]\nHm.";
        /** @type {((delta: string) => void)[]} */
        const listeners = [];
        const finished = (async () => {
          await new Promise((resolve) => setImmediate(resolve));
          if (fail) throw Object.assign(new Error("ended the stream early"), { code: "protocol" });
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
  assert.ok(failed, "the first caller request failed");
  assert.ok(result.utterances.some((u) => u.speaker === "caller" && u.text === "Please wait."), "the retried line is in the transcript");
  assert.ok(callerRequests >= 2);
});

/**
 * A client for a four-turn shift whose second round slips (policy talk) and whose fifth customer request is the replay's reply.
 * @param {string} callerPrompt
 * @param {string[]} callerHeard What the caller model was told, per request.
 */
function slipClient(callerPrompt, callerHeard) {
  const customerReplies = [
    "[signals: apology, restated_problem]\nThank you. So what happens now?",
    "[signals: policy_recital]\nAn estimate. I paid extra for that.",
    "[signals: apology, ownership, concrete_step]\nToday, and free. Okay.",
    "[signals: concrete_step, ownership]\nA call tomorrow. Fine.",
    "[signals: apology, restated_problem, concrete_step]\nThat is what I wanted to hear.",
  ];
  let customer = 0;
  const callerLines = ["I am sorry about the delay.", "Our terms say times are estimates.", "I will take care of it and send a new one today.", "I will call you tomorrow with the tracking.", "I am sorry. Your tree is nine days late and I am sending a new one today."];
  let caller = 0;
  return {
    messages: {
      /** @param {{ system?: unknown, messages: { role: string, content: unknown }[] }} params */
      stream(params) {
        const system = systemText(params.system);
        let text;
        if (system.includes(callerPrompt)) {
          callerHeard.push(String(params.messages.at(-1)?.content));
          text = callerLines[caller++] ?? "Okay.";
        } else if (system === systemText(supervisor.SYSTEM_PROMPT)) text = "You turned it around. Want to try the slipped moment again?";
        else text = customerReplies[customer++] ?? "[signals: none]\nHm.";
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
}

test("playLiveCall: only the rewind caller is offered the rewind, accepts it and answers the replayed line", async () => {
  const callerPrompt = "You are the rewind test caller.";
  /** @type {string[]} */
  const heard = [];
  const result = await playLiveCall({ caller: { id: "second-chance", prompt: callerPrompt, rewind: true }, client: /** @type {any} */ (slipClient(callerPrompt, heard)), model: "m", setTag: () => {} });
  assert.deepEqual(result.problems, []);
  assert.equal(result.outcome, "resolved");
  assert.deepEqual(result.rewind, { round: 2, firstChange: 1, secondChange: -2, verdict: "better" });
  const texts = result.utterances.map((u) => u.text);
  assert.ok(texts.includes(supervisor.REWIND_OFFER_PHONE_LINE));
  const replayed = texts.indexOf("Thank you. So what happens now?", texts.indexOf(supervisor.REWIND_OFFER_PHONE_LINE));
  assert.ok(replayed > 0, "the customer says the line before the worst round again after the offer");
  assert.equal(result.utterances[replayed + 1]?.speaker, "caller");
  assert.equal(texts[replayed + 2], "That is what I wanted to hear.");
  assert.equal(texts[replayed + 3], supervisor.REWIND_LINES.better);
  assert.deepEqual(result.requests, { customer: 5, supervisor: 1, caller: 5 });
  assert.ok(heard.at(-1)?.includes("The customer says the line again: Thank you. So what happens now?"), "the caller model hears the line it must answer");

  const plain = await playLiveCall({ caller: { id: "plain", prompt: callerPrompt }, client: /** @type {any} */ (slipClient(callerPrompt, [])), model: "m", setTag: () => {} });
  assert.equal(plain.rewind, null);
  assert.ok(!plain.utterances.some((u) => u.text === supervisor.REWIND_OFFER_PHONE_LINE), "no offer for the others, so their results stay comparable");
  assert.deepEqual(plain.requests, { customer: 4, supervisor: 1, caller: 4 });
});
