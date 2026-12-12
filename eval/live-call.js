// @ts-check
import { buildApp } from "../src/app.js";
import { resolveSignatureSettings } from "../src/security/twilio-signature.js";
import * as supervisor from "../src/characters/supervisor.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { REWIND_SETTLE_MS, rewindOf, rewindSettings, waitForOffer } from "./rewind-step.js";

/** How long to wait after a reply for a whisper tip, which the server sends as a message of its own right after it. */
const TIP_WAIT_MS = 50;

// Live mode: a model plays the caller against the real server, which talks to the real character model.
// Everything runs in this process; the transcript stays in memory and is only handed to the judge.

/** @typedef {import("./checks.js").Utterance} Utterance */
/** @typedef {{ messages: { stream(params: any): any } }} ModelClient */

// A caller who only mumbles gets a fixed "say that again" line that is no customer turn, so the cap is above the
// session's nine counted turns.
export const MAX_LIVE_TURNS = 14;

/** @param {unknown} system */
function systemText(system) {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) return system.map((block) => (typeof block?.text === "string" ? block.text : "")).join("");
  return "";
}

/**
 * Wraps the character client: counts requests per character and reads the shift numbers the server sends to the
 * supervisor for the debrief, so outcome and mood curve come from the server itself.
 *
 * @param {ModelClient} inner
 * @param {(tag: string) => void} setTag Tells the timing recorder whose request comes next.
 */
export function recordingClient(inner, setTag) {
  const counts = { customer: 0, supervisor: 0 };
  /** @type {{ outcome: string, moodCurve: number[] } | null} */
  let shift = null;
  const client = {
    messages: {
      /** @param {{ system?: unknown, messages: { role: string, content: unknown }[] }} params */
      stream(params) {
        const isSupervisor = systemText(params.system) === supervisor.SYSTEM_PROMPT;
        counts[isSupervisor ? "supervisor" : "customer"]++;
        setTag(isSupervisor ? "supervisor" : "customer");
        const last = params.messages.at(-1);
        const text = typeof last?.content === "string" ? last.content : "";
        if (isSupervisor && text.startsWith("[shift over]")) shift = parseShift(text);
        return inner.messages.stream(params);
      },
    },
  };
  return { client, counts, shift: () => shift };
}

/**
 * Reads the numbers out of `debriefRequest()` (src/call/debrief.js).
 *
 * @param {string} text
 * @returns {{ outcome: string, moodCurve: number[] }}
 */
export function parseShift(text) {
  const outcome = /^outcome: (\S+)/m.exec(text)?.[1] ?? "none";
  const start = Number(/^mood: (\d+) at start/m.exec(text)?.[1]);
  const curve = /^mood curve: (.+)$/m.exec(text)?.[1] ?? "none";
  const after = curve === "none" ? [] : curve.split(",").map((value) => Number(value.trim()));
  return { outcome, moodCurve: [...(Number.isFinite(start) ? [start] : []), ...after] };
}

/** A provider error worth one more try: a stream that ended early, a timeout or a lost connection. @param {unknown} error */
export function isProviderHiccup(error) {
  const code = /** @type {{ code?: unknown }} */ (error)?.code;
  return code === "protocol" || code === "timeout" || code === "network";
}

/**
 * Asks the caller model for its next line.
 *
 * @param {ModelClient} client
 * @param {string} model
 * @param {string} prompt
 * @param {{ role: "user" | "assistant", content: string }[]} history Appended to.
 * @param {string} heard What the caller just heard.
 */
async function callerSays(client, model, prompt, history, heard) {
  history.push({ role: "user", content: heard });
  const request = () => client.messages.stream({ model, max_tokens: 200, system: prompt, messages: history }).finalMessage();
  /** @type {Awaited<ReturnType<typeof request>>} */
  let message;
  try {
    message = await request();
  } catch (error) {
    // The caller model only plays the test: a stream the free tier cut off or dropped is asked once more, so one
    // provider hiccup does not fail the whole call. A used-up quota is not retried.
    if (!isProviderHiccup(error)) throw error;
    message = await request();
  }
  const raw = /** @type {{ text?: string }[]} */ (message.content).map((block) => block.text ?? "").join("");
  // Speech recognition delivers plain words: no quotes, no stage directions, one line.
  const line = raw.replace(/\([^)]*\)|\*[^*]*\*/g, "").replace(/["“”]/g, "").replace(/\s+/g, " ").trim() || "Uh.";
  history.push({ role: "assistant", content: line });
  return line;
}

/**
 * @param {object} options
 * @param {{ id: string, prompt: string, rewind?: boolean }} options.caller `rewind`: this caller accepts the rewind after the debrief; for every
 *   other caller it is off, so their results stay comparable.
 * @param {ModelClient} options.client Shared model client (spacing and retries live there).
 * @param {string} options.model
 * @param {(tag: string) => void} options.setTag
 * @param {number} [options.replyTimeoutMs]
 * @param {import("../src/scenarios/format.js").Scenario} [options.scenario] The case, and so the customer, of the call.
 *   Default: what a first-time caller gets (customer one).
 */
export async function playLiveCall({ caller, client, model, setTag, replyTimeoutMs = 240_000, scenario }) {
  const recording = recordingClient(client, setTag);
  // No silence timer and no time budget: the caller model and the spacing of requests are slower than a person,
  // and the run must measure the characters, not the rate limit. Timeout still comes after eight customer turns.
  const app = buildApp({
    client: /** @type {any} */ (recording.client),
    session: { rewind: rewindSettings(Boolean(caller.rewind)), closingDelayMs: () => 10, silenceMs: 0, maxElapsedMs: Number.MAX_SAFE_INTEGER, maxCallMs: 0 },
    // The simulated Twilio side does not sign its requests; a local .env with signature checks must not refuse it.
    signature: resolveSignatureSettings({ mode: "off" }),
    // Another customer than the first: her or his case is played as if the level had chosen it.
    ...(scenario && { scenarios: { byName: new Map([[scenario.id, scenario]]), forced: scenario } }),
  });
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  /** @type {string | null} */
  let shiftCode = null;
  app.shiftReports.subscribe((event) => {
    if (event.type === "start") shiftCode = event.code;
  });
  const call = new SimulatedCall({ baseUrl });
  /** @type {Utterance[]} */
  const utterances = [];
  /** @type {string[]} */
  const problems = [];
  /** What is worth knowing but is not the harness's fault. @type {string[]} */
  const notes = [];
  let offerMissing = false;
  /** @param {{ text: string, lang: string | undefined }} spoken */
  const record = ({ text, lang }) =>
    utterances.push({ speaker: lang === supervisor.VOICE.language ? "supervisor" : "customer", text });
  /** @type {{ role: "user" | "assistant", content: string }[]} */
  const history = [];
  let turns = 0;
  try {
    const setup = await call.setup();
    if (!setup.relay) throw new Error("The server did not connect the call to ConversationRelay.");
    const greeting = setup.welcomeGreeting ?? "";
    if (greeting) utterances.push({ speaker: "supervisor", text: greeting });
    const opening = await call.nextUnprompted({ timeoutMs: 10_000 });
    record(opening);
    // Entries of `call.unprompted` already recorded: the opening is the first.
    let recorded = 1;
    let heard = `Your shift lead says: ${greeting}\nThen the customer is put through and says: ${opening.text}`;
    while (turns < MAX_LIVE_TURNS && !call.ended) {
      setTag("caller");
      const line = await callerSays(client, model, caller.prompt, history, heard);
      utterances.push({ speaker: "caller", text: line });
      const reply = await call.say(line, { timeoutMs: replyTimeoutMs }).catch((error) => {
        if (call.ended?.by === "server") return null;
        throw error;
      });
      turns++;
      if (reply) record(reply);
      if (!reply || recording.counts.supervisor > 0 || call.ended) break;
      heard = reply.text;
      // A whisper tip follows the reply as a message of its own; give it a moment to arrive, then let the caller hear it.
      await new Promise((resolve) => setTimeout(resolve, TIP_WAIT_MS));
      for (const spoken of call.unprompted.slice(recorded)) {
        record(spoken);
        heard += `\nYour shift lead whispers: ${spoken.text}`;
      }
      recorded = call.unprompted.length;
    }
    if (recording.counts.supervisor > 0 && caller.rewind && !call.ended) {
      // The supervisor offers to replay the worst moment: say yes, hear the customer's line again, answer it, then the comparison follows.
      if (await waitForOffer(call, replyTimeoutMs)) {
        const debriefed = call.unprompted.slice(recorded);
        for (const spoken of debriefed) record(spoken);
        recorded = call.unprompted.length;
        const line = await call.say("Yes.", { timeoutMs: replyTimeoutMs });
        record(line);
        await new Promise((resolve) => setTimeout(resolve, REWIND_SETTLE_MS));
        setTag("caller");
        const answer = await callerSays(
          client,
          model,
          caller.prompt,
          history,
          `Your shift lead debriefs the call: ${debriefed.map((spoken) => spoken.text).join(" ")}\nYou said yes to practising again. The customer says the line again: ${line.text}`,
        );
        utterances.push({ speaker: "caller", text: answer });
        const replayed = await call.say(answer, { timeoutMs: replyTimeoutMs });
        record(replayed);
      } else offerMissing = true;
    }
    if (recording.counts.supervisor > 0) {
      /** @type {NodeJS.Timeout | undefined} */
      let timer;
      const ended = await Promise.race([
        call.closed.then(() => true),
        new Promise((resolve) => (timer = setTimeout(resolve, replyTimeoutMs, false))),
      ]);
      clearTimeout(timer);
      if (!ended) problems.push("The server did not end the call after the debrief.");
      for (const spoken of call.unprompted.slice(recorded)) record(spoken);
    }
  } finally {
    await call.hangup().catch(() => {});
    await app.close();
  }
  if (call.protocolErrors.length > 0) problems.push(`Messages Twilio would reject: ${[...new Set(call.protocolErrors)].join("; ")}`);
  const shift = recording.shift();
  const rewind = rewindOf(app.shiftReports, shiftCode);
  if (caller.rewind && !rewind) {
    // The offer needs a worst round that is no silence. A shift without one is not a failure of the harness or the server.
    const worst = shiftCode ? app.shiftReports.get(shiftCode)?.evaluation?.worstRound : undefined;
    if (!worst) notes.push("The shift had no worst round (the mood never rose), so no rewind was offered.");
    else if (worst.silence) notes.push("The worst round was a silence, so no rewind was offered.");
    else if (offerMissing) problems.push("The supervisor made no rewind offer.");
    else problems.push("The rewind caller got no replay of the worst moment.");
  }
  if (!shift) problems.push(`The call reached no outcome within ${MAX_LIVE_TURNS} caller turns.`);
  // A shift that ended before the customer answered even once evaluated nothing (it happened once, when a budget
  // timer fired at once); it must not pass as a good score.
  else if (shift.moodCurve.length === 0) problems.push("The shift ended before the customer answered the caller once.");
  return {
    outcome: shift?.outcome ?? "none",
    moodCurve: shift?.moodCurve ?? [],
    turnsPlayed: turns,
    utterances,
    requests: { customer: recording.counts.customer, supervisor: recording.counts.supervisor, caller: turns + (rewind ? 1 : 0) },
    rewind,
    problems,
    notes,
  };
}
