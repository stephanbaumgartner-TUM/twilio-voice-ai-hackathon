// @ts-check
import { Conversation } from "../agent.js";
import { customerCharacter, customerFor, customerOpeningLine, supervisorCharacter } from "../characters/index.js";
import * as supervisor from "../characters/supervisor.js";
import { lateDelivery } from "../scenarios/late-delivery.js";
import { latency as sharedLatency } from "../metrics.js";
import { logError, logEvent, shortSid } from "../log.js";
import { evaluateShift, debriefRequest } from "./debrief.js";
import { FORGET_KEY, asksToBeForgotten } from "./forget.js";
import { firstTimePlan } from "./plan.js";
import { applyTurn, initialMood, outcome as outcomeOf, DEFAULT_MAX_ELAPSED_MS, LATE_FROM_MS, RESOLVED_MOOD } from "./mood.js";
import { DEFAULT_SUPERVISOR_VOICE, DEFAULT_VOICE_BANDS, bandCode, moodBand } from "../voices.js";
import { createStageLineFilter, spokenPart } from "./stage-line.js";
import { withMoodNote } from "../characters/customer-rules.js";

// One phone call from the first line to `end`. The session owns the phase, one Conversation per
// character (own history, own frozen system prompt), the mood state and the stage-line filter.
// It knows the ConversationRelay message shapes but not the socket: everything goes out through `send`.
//
// Phases:
//   briefing  The supervisor's greeting is the TwiML welcome greeting. Nothing reaches a model.
//   customer  The customer of the case (Dana, Walter or June) speaks first (fixed line), then every prompt is a turn
//             with her or him.
//   debrief   The supervisor gets the numbers of the shift and speaks the closing. Prompts are ignored, except that
//             a caller who asks to be forgotten (words or the star key) gets their memory deleted.
//   ended     `end` was sent, or the call is over.

/** @typedef {"briefing" | "customer" | "debrief" | "ended"} Phase */
/** @typedef {{ language: string }} Voice */
/**
 * A customer reply that is being timed.
 *
 * @typedef {object} MeasuredTurn
 * @property {import("../metrics.js").TurnTimer} timer
 * @property {number | null} latencyMs Set by the first spoken token.
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {boolean} usage Whether the model reported token counts.
 * @property {boolean} logged
 */

/** Speaking pace used to guess how long Twilio needs to play a text: about 150 words a minute. */
const MS_PER_WORD = 400;
/** Covers text-to-speech start-up and the network on top of the words. */
const PLAYBACK_MARGIN_MS = 1500;
const MAX_PLAYBACK_MS = 30_000;
/**
 * What the supervisor says when the server shuts down during a call (a deployment or restart). A fixed line,
 * no model call, so it also works when the model is the problem. Short, because the host gives the process
 * only a few seconds after SIGTERM.
 */
export const RESTART_LINE = "Sorry, we are restarting the line. Please call back in a minute.";

/** The longest delay `setTimeout` accepts. A larger one (such as `Number.MAX_SAFE_INTEGER`) fires after one millisecond. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** How long the caller may stay silent after the customer's words have played before she reacts. */
export const DEFAULT_SILENCE_MS = 7000;
/** How long the caller may stay silent after her nudge has played. A caller who never spoke then hears the supervisor's goodbye. */
export const DEFAULT_SILENCE_FOLLOWUP_MS = 10_000;

/** Short sounds that are not words: a caller who only says these has not said anything. */
// "mhm", "uh-huh" and "mm-hmm" are not here: on the phone they mean yes.
const FILLERS = new Set(["uh", "um", "uhm", "umm", "er", "erm", "ah", "eh", "hm", "hmm", "hmmm", "mm", "mmm", "huh", "oh", "ooh"]);

/**
 * Whether a prompt is blank or too short to answer: fewer than two letters (a number counts: speech recognition
 * writes spoken numbers as digits), or nothing but filler sounds.
 *
 * @param {string} text
 */
export function isUnintelligible(text) {
  if (/\p{N}/u.test(text)) return false;
  const compact = text.toLowerCase().replace(/[^\p{L}\s]/gu, "");
  if (/\b(?:uh ?huh|mm ?hmm|mhm)\b/.test(compact)) return false;
  const words = text.toLowerCase().replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  if (words.every((word) => FILLERS.has(word))) return true;
  return words.join("").length < 2;
}

/**
 * How long Twilio needs to speak `text`. ConversationRelay documents no event that says
 * playback has finished, so this is a guess that errs on the long side.
 *
 * @param {string} text
 */
export function estimateSpeechMs(text) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.min(MAX_PLAYBACK_MS, PLAYBACK_MARGIN_MS + words * MS_PER_WORD);
}

export class CallSession {
  /** @type {Phase} */
  phase = "briefing";

  /** @type {import("../shift/reports.js").ShiftTracker | null} */
  #shift;
  #send;
  #now;
  #closingDelayMs;
  #maxElapsedMs;
  #lateFromMs;
  /** Ends the customer phase when its time budget is over, also when the caller keeps talking. @type {NodeJS.Timeout | null} */
  #budgetTimer = null;
  /** The budget ran out while a customer reply was being generated: the shift ends as soon as it is spoken. */
  #budgetOver = false;
  #customer;
  /** The customer character of this call: fixed lines, voice and temperament. @type {import("../characters/customer-rules.js").CustomerModule} */
  #character;
  #supervisor;
  #mood;
  /** The case of this call. */
  #scenario;
  /** What the customer says first: the case's line, or her line for a returning caller. */
  #openingLine;
  /** Her fixed last words when the shift ended; `end` also waits for their playback. */
  #customerLastLine = "";
  #startedAt = 0;
  /** Who is speaking, or spoke last. `fixed`: a line that no model produced. @type {{ voice: Voice, role: "customer" | "supervisor", fixed: boolean } | null} */
  #speaker = null;
  /** Whether the next token starts a new utterance (and so carries `lang`). */
  #utteranceStart = true;
  /** @type {ReturnType<typeof createStageLineFilter> | null} */
  #filter = null;
  /** @type {import("./mood.js").Outcome | null} */
  #outcome = null;
  /** @type {import("./debrief.js").Evaluation | null} */
  #evaluation = null;
  /** Customer replies in a row with no signal at all; from the second one on they count as `no_progress`. */
  #emptyTurns = 0;
  /** Signals the server measured since the last customer reply, for the next one. @type {import("./mood.js").Signal[]} */
  #serverSignals = [];
  #generation = 0;
  #closingText = "";
  /** @type {NodeJS.Timeout | null} */
  #endTimer = null;
  #maxCallMs;
  #closingLeadMs;
  #timers;
  #hangUp;
  #latency;
  #callId;
  /** The reply being timed, or null. */
  /** @type {MeasuredTurn | null} */
  #turn = null;
  #turnCount = 0;
  /** Set when a debrief started, or the call was cut short. @type {string | null} */
  #endedBy = null;
  #endSent = false;
  /** @type {NodeJS.Timeout | null} */
  #closingTimer = null;
  /** @type {NodeJS.Timeout | null} */
  #hardTimer = null;
  /** @type {NodeJS.Timeout | null} */
  #silenceTimer = null;
  #silenceMs;
  #silenceFollowupMs;
  /** Whether the caller has said anything intelligible since the call started. */
  #callerSpoke = false;
  /** Whether the customer's nudge is still unanswered. */
  #nudged = false;
  /** Unintelligible inputs in a row. */
  #unclear = 0;
  /** How many silences the customer reacted to, to pick her next line. */
  #silences = 0;
  /** What the customer has said so far in the utterance being sent, to estimate its playback. */
  #customerUtterance = "";
  /** The customer's last complete utterance. */
  #lastCustomerText = "";
  /** Whether a customer model reply is being generated. The silence timer never runs meanwhile. */
  #replying = false;
  #plan;
  #memory;
  /** The memory operations of this call, one after the other: a save is always finished before a delete starts. @type {Promise<void>} */
  #memoryWork = Promise.resolve();
  /** The caller asked to be forgotten: this call's shift is not saved any more. */
  #forgotten = false;
  /** A request to be forgotten came while the supervisor was still speaking her debrief: the deletion is already queued, this is its result, and only the spoken confirmation waits. @type {Promise<boolean | false | null> | null} */
  #forgetPending = null;
  #debriefReplying = false;
  #supervisorVoice;
  /** Mood thresholds of the customer's voice bands. @type {Pick<import("../voices.js").VoiceBands, "enabled" | "heatedFrom" | "calmUntil">} */
  #voiceBands;
  /** Whisper tips spoken in this call (keys of `supervisor.WHISPER_TIPS`). @type {Set<string>} */
  #tipsGiven = new Set();
  /** The customer rounds counted when the last tip was spoken: the streak starts again after it. */
  #tipBaseTurns = 0;
  /** The words of the last tip, to tell an interruption of the tip from one of the customer's reply. */
  #lastTip = "";
  /** The caller talked over the customer during the reply that is being generated: no tip follows it. */
  #interruptedThisReply = false;

  /**
   * @param {object} options
   * @param {ConstructorParameters<typeof Conversation>[0]["client"]} options.client
   * @param {(message: Record<string, unknown>) => void} options.send Sends one WebSocket message to Twilio.
   * @param {import("../tools/index.js").CallInfo} [options.call]
   * @param {() => number} [options.now] Clock in milliseconds. Tests inject a fake one.
   * @param {(closingText: string) => number} [options.closingDelayMs] How long to wait after the closing
   *   was sent before `end`, so Twilio can finish playing it. Default: `estimateSpeechMs`.
   * @param {number} [options.maxElapsedMs] The customer's time budget.
   * @param {number} [options.lateFromMs] From this time of the customer phase on, calming signals weigh more (see `LATE_FROM_MS`).
   * @param {number} [options.maxCallMs] Hard limit on the call, from `start()`. 0: none. At the limit `end` is sent
   *   and `hangUp` is called, whatever is going on. `closingLeadMs` before it, the supervisor says `OUT_OF_TIME_LINE`.
   * @param {number} [options.closingLeadMs]
   * @param {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [options.timers] Tests inject fake ones.
   * @param {() => void} [options.hangUp] Closes the socket after the hard limit sent `end`.
   * @param {Pick<typeof sharedLatency, "startTurn">} [options.latency] Where reply latencies are recorded. Default: the process-wide window.
   * @param {string} [options.callId] Short call id for the log lines.
   * @param {import("../shift/reports.js").ShiftTracker} [options.shift] The shift report of this call (src/shift/). Gets every round
   *   as it is counted and the evaluation when the debrief starts; its code is spoken after the debrief. Without it nothing is reported.
   * @param {import("./plan.js").CallPlan} [options.plan] Made by /twiml: the caller's key, the customer and what the call began with.
   *   Default: a first-time caller who meets customer one and is not remembered.
   * @param {import("../memory/store.js").MemoryStore | null} [options.memory] Where the shift is saved and where "forget me" deletes.
   *   Without it, or for a caller without a number, nothing is stored.
   * @param {import("../scenarios/format.js").Scenario} [options.scenario] The case the customer calls about (see `chooseScenario`).
   *   Sets her start mood, her opening line and the texts of both prompts. Default: the built-in case. The plan's result of
   *   the last shift (`plan.previous`) only applies when the plan's customer plays this same case.
   * @param {Pick<import("../voices.js").VoiceBands, "enabled" | "heatedFrom" | "calmUntil">} [options.voiceBands] Mood thresholds of the customer's voice bands (`CR_VOICE_BANDS`, `CR_VOICE_HEATED_FROM_MOOD`, `CR_VOICE_CALM_UNTIL_MOOD`). Off by default: always the neutral code.
   * @param {string} [options.supervisorVoice] The configured supervisor voice (`CR_VOICE_SUPERVISOR`). Decides whether a whisper tip
   *   starts with an audio tag or with a spoken "Psst.".
   * @param {number} [options.silenceMs] How long the caller may stay silent, counted from the estimated end of
   *   the customer's playback, before the server counts a `silence` turn. 0: no silence timer.
   * @param {number} [options.silenceFollowupMs] How long after her nudge has played the next silence is counted. A caller
   *   who has not said anything at all by then hears the supervisor's goodbye instead, and the call ends (`silent`).
   */
  constructor({
    client,
    send,
    call = {},
    now = Date.now,
    closingDelayMs = estimateSpeechMs,
    maxElapsedMs = DEFAULT_MAX_ELAPSED_MS,
    lateFromMs = LATE_FROM_MS,
    maxCallMs = 0,
    closingLeadMs = 15_000,
    timers = { setTimeout, clearTimeout },
    hangUp = () => {},
    latency = sharedLatency,
    callId = shortSid(call.callSid),
    supervisorVoice = DEFAULT_SUPERVISOR_VOICE,
    voiceBands = DEFAULT_VOICE_BANDS,
    silenceMs = DEFAULT_SILENCE_MS,
    silenceFollowupMs = DEFAULT_SILENCE_FOLLOWUP_MS,
    shift,
    plan = firstTimePlan(call.from),
    memory = null,
    scenario = lateDelivery,
  }) {
    this.#supervisorVoice = supervisorVoice;
    this.#voiceBands = voiceBands;
    this.#plan = plan;
    this.#memory = memory;
    this.#scenario = scenario;
    this.#mood = initialMood(scenario.startMood);
    // The last result with her counts only if this call plays the case the plan chose (SCENARIO_FORCE may differ).
    const previous = plan.customer.scenario === scenario.id ? plan.previous : null;
    this.#character = customerFor(scenario);
    this.#openingLine = customerOpeningLine(scenario, previous);
    this.#shift = shift ?? null;
    this.#silenceMs = silenceMs;
    this.#silenceFollowupMs = silenceFollowupMs;
    this.#latency = latency;
    this.#callId = callId;
    this.#maxCallMs = maxCallMs;
    this.#closingLeadMs = closingLeadMs;
    this.#timers = timers;
    this.#hangUp = hangUp;
    this.#send = send;
    this.#now = now;
    this.#closingDelayMs = closingDelayMs;
    this.#maxElapsedMs = maxElapsedMs;
    this.#lateFromMs = lateFromMs;
    this.#customer = new Conversation({
      // The prompt and the opening line are chosen here, once, from the case and the result of the last shift with her.
      ...customerCharacter(scenario, previous),
      client,
      call,
      say: (token, last) => this.#customerSays(token, last),
      // The stage line is never spoken: a reply that is nothing but a stage line gets her fixed line.
      spokenText: spokenPart,
      onUsage: ({ inputTokens, outputTokens }) => {
        const turn = this.#turn;
        if (!turn) return;
        turn.usage = true;
        turn.inputTokens += inputTokens;
        turn.outputTokens += outputTokens;
      },
    });
    this.#supervisor = new Conversation({
      ...supervisorCharacter(scenario),
      client,
      call,
      say: (token, last) => {
        this.#closingText += token;
        this.#emit(supervisor.VOICE, token, last);
      },
    });
  }

  /** The call is connected (`setup` arrived): the customer is put through and speaks first. */
  start() {
    if (this.phase !== "briefing") return;
    this.phase = "customer";
    this.#startedAt = this.#now();
    this.#phaseChanged();
    this.#speakFixed("customer", this.#character.VOICE, this.#openingLine);
    // Twilio plays the supervisor's welcome greeting before the opening line, so the caller hears both first.
    this.#startSilenceTimer(`${this.#plan.greeting} ${this.#openingLine}`);
    // Node fires a timer with a delay above MAX_TIMER_MS at once, so a budget that large means "no budget timer".
    if (this.#maxElapsedMs > 0 && this.#maxElapsedMs <= MAX_TIMER_MS) {
      this.#budgetTimer = this.#timers.setTimeout(() => this.#onBudgetOver(), this.#maxElapsedMs);
    }
    if (this.#maxCallMs > 0) {
      this.#closingTimer = this.#timers.setTimeout(() => this.#outOfTime(), Math.max(0, this.#maxCallMs - this.#closingLeadMs));
      this.#hardTimer = this.#timers.setTimeout(() => this.#cutOff(), this.#maxCallMs);
    }
  }

  /**
   * The customer phase used up its time budget. The customer ends the conversation in role, then the debrief follows.
   * The outcome rules only look at the clock when a turn is counted; this timer makes the budget a real limit.
   */
  #onBudgetOver() {
    this.#budgetTimer = null;
    if (this.phase !== "customer") return;
    if (this.#replying) {
      this.#budgetOver = true;
      return;
    }
    this.#stopSilenceTimer();
    this.#generation++;
    this.#turn = null;
    this.#finish("timeout").catch((error) => logError("call_flow", error, { callId: this.#callId }));
  }

  /**
   * The call is about to hit its maximum duration. Whatever a model is saying is aborted, the supervisor
   * says a fixed closing line (no model call), and `end` follows after the estimated playback time.
   */
  #outOfTime() {
    this.#closingTimer = null;
    this.#closeWith(supervisor.OUT_OF_TIME_LINE, "out_of_time");
  }

  /**
   * The server is shutting down. Same ending as the time limit, with a different sentence: the caller hears
   * why the call ends, and `end` hands the call back to Twilio after the estimated playback time.
   */
  endForRestart() {
    if (this.phase === "ended") return;
    if (this.phase === "briefing") {
      // Nothing has been said yet, so there is nothing to explain.
      this.#endSent = true;
      this.#send({ type: "end" });
      return;
    }
    this.#closeWith(RESTART_LINE, "restart");
  }

  /**
   * @param {string} line Fixed supervisor sentence.
   * @param {string} reason Reported as the call's outcome.
   */
  #closeWith(line, reason) {
    this.#stopSilenceTimer();
    if (this.phase === "ended" || this.phase === "briefing") return;
    this.phase = "ended";
    this.#generation++;
    if (this.#endTimer) this.#timers.clearTimeout(this.#endTimer);
    this.#customer.close();
    this.#supervisor.close();
    this.#endedBy = reason;
    this.#turn = null;
    this.#phaseChanged(reason);
    // The aborted reply was closed with an empty last token, so the next token starts an utterance.
    this.#utteranceStart = true;
    this.#speakFixed("supervisor", supervisor.VOICE, line);
    this.#endTimer = this.#timers.setTimeout(() => {
      this.#endTimer = null;
      this.#endSent = true;
      this.#send({ type: "end" });
    }, this.#closingDelayMs(line));
  }

  /** The hard backstop: the call ends now, however far the closing got. */
  #cutOff() {
    this.#hardTimer = null;
    this.#clearTimers();
    this.phase = "ended";
    this.#generation++;
    this.#customer.close();
    this.#supervisor.close();
    this.#endedBy = "cut_off";
    this.#turn = null;
    this.#phaseChanged("cut_off");
    if (!this.#endSent) this.#send({ type: "end" });
    this.#hangUp();
  }

  #clearTimers() {
    for (const timer of [this.#endTimer, this.#budgetTimer, this.#closingTimer, this.#hardTimer, this.#silenceTimer]) {
      if (timer) this.#timers.clearTimeout(timer);
    }
    this.#endTimer = this.#budgetTimer = this.#closingTimer = this.#hardTimer = this.#silenceTimer = null;
  }

  #stopSilenceTimer() {
    if (this.#silenceTimer) this.#timers.clearTimeout(this.#silenceTimer);
    this.#silenceTimer = null;
  }

  /**
   * The customer finished an utterance. If the caller says nothing until it has played and the
   * silence budget is over, she counts a `silence` turn.
   *
   * @param {string} text What she said, to estimate how long it plays.
   */
  #startSilenceTimer(text) {
    this.#stopSilenceTimer();
    if (this.#silenceMs <= 0 || this.phase !== "customer" || this.#replying) return;
    const wait = this.#nudged ? this.#silenceFollowupMs : this.#silenceMs;
    this.#silenceTimer = this.#timers.setTimeout(() => this.#onSilence(), estimateSpeechMs(text) + wait);
  }

  /**
   * The caller left the customer waiting. ConversationRelay has no silence event, so the server measures it.
   * A silence is a turn of its own: the mood engine counts `silence` and the outcome is checked, so a caller who
   * says nothing ends the shift. Otherwise she reacts with a fixed line (no model call) and the timer starts again.
   */
  #onSilence() {
    this.#silenceTimer = null;
    if (this.phase !== "customer" || this.#replying) return;
    if (this.#nudged && !this.#callerSpoke) {
      // She nudged, and a caller who has not said a word still says nothing: the supervisor ends the call.
      this.#closeWith(supervisor.SILENT_GOODBYE_LINE, "silent");
      return;
    }
    this.#silenceTurn();
  }

  /** One counted silence: the mood engine gets `silence`, then the shift ends or the customer nudges. */
  #silenceTurn() {
    this.#unclear = 0;
    this.#generation++;
    // The fixed lines that follow are no model reply: they must not be timed as one.
    this.#turn = null;
    this.#applyTurn(["silence"]);
    if (this.#outcome) {
      this.#finish(this.#outcome).catch((error) => logError("call_flow", error, { callId: this.#callId }));
      return;
    }
    const lines = this.#character.SILENCE_LINES;
    const line = lines[this.#silences++ % lines.length] ?? lines[0] ?? "";
    this.#speakFixed("customer", this.#character.VOICE, line);
    this.#nudged = true;
    this.#startSilenceTimer(line);
  }

  /**
   * A prompt that is blank or only a filler sound. The customer asks in role to repeat (fixed line, no model call,
   * nothing in her history, no mood change). The second one in a row counts as a silence.
   */
  #onUnintelligible() {
    if (this.#replying) return; // she is talking: a stray sound changes nothing
    this.#stopSilenceTimer();
    this.#turn = null;
    if (++this.#unclear >= 2) {
      // Counts like the silence timer: a caller who has never said a word hears the goodbye after her nudge.
      if (this.#nudged && !this.#callerSpoke) this.#closeWith(supervisor.SILENT_GOODBYE_LINE, "silent");
      else this.#silenceTurn();
      return;
    }
    this.#generation++;
    this.#speakFixed("customer", this.#character.VOICE, this.#character.REPEAT_LINE);
    this.#startSilenceTimer(this.#character.REPEAT_LINE);
  }

  /**
   * The caller said something. Resolves when the reply, and the switch to the next phase
   * that may follow it, are done. Prompts in the briefing and debrief phases are ignored.
   *
   * @param {string} text
   */
  async onPrompt(text) {
    // Only one thing is looked for in the debrief: a request to be forgotten. The text goes to no model.
    if (this.phase === "debrief" && asksToBeForgotten(text)) await this.#forget();
    if (this.phase !== "customer") return;
    // Only words reach the history: a missing or non-string prompt is not something the caller said.
    if (typeof text !== "string") return;
    if (isUnintelligible(text)) {
      this.#onUnintelligible();
      return;
    }
    this.#stopSilenceTimer();
    this.#callerSpoke = true;
    this.#nudged = false;
    this.#unclear = 0;
    if (this.#budgetOver) {
      // The time budget is over: no further model reply, she says her time-out line and the debrief follows.
      this.#stopSilenceTimer();
      this.#generation++;
      this.#replying = false;
      await this.#finish(this.#outcome ?? "timeout");
      return;
    }
    const generation = ++this.#generation;
    this.#interruptedThisReply = false;
    this.#speaker = { voice: this.#character.VOICE, role: "customer", fixed: false };
    // A newer prompt replaces the timer of a reply that has not started speaking: it leaves no sample.
    /** @type {MeasuredTurn} */
    const turn = {
      timer: this.#latency.startTurn(),
      latencyMs: null,
      inputTokens: 0,
      outputTokens: 0,
      usage: false,
      logged: false,
    };
    this.#turn = turn;
    this.#replying = true;
    try {
      await this.#customer.respond(withMoodNote(this.#mood.mood, text));
      this.#logTurn(turn);
      // A newer prompt took over this reply, or the call ended meanwhile.
      if (generation !== this.#generation || this.phase !== "customer") return;
      this.#replying = false;
      const outcome = this.#outcome ?? (this.#budgetOver ? "timeout" : null);
      if (outcome) await this.#finish(outcome);
      else this.#startSilenceTimer(`${this.#lastCustomerText} ${this.#whisper()}`);
    } catch (error) {
      if (generation === this.#generation) this.#replying = false;
      logError("call_flow", error, { callId: this.#callId });
      // A failed reply after the budget ran out must still end the shift.
      if (generation === this.#generation && this.phase === "customer" && this.#budgetOver) {
        await this.#finish(this.#outcome ?? "timeout").catch((finishError) => logError("call_flow", finishError, { callId: this.#callId }));
      }
    }
  }

  /**
   * Whisper coaching. Right after a customer reply, if the caller is stuck, the supervisor speaks one fixed tip in her voice:
   * the customer's mood has not gone down in the last two rounds since the last tip (or the start), which includes going up twice.
   * At most `MAX_WHISPER_TIPS` per call, never the same tip twice. The tip goes to nobody's history: the customer did not hear it
   * and the supervisor's conversation does not need it. It is no customer round and starts no model request.
   *
   * @returns {string} What was spoken, to estimate its playback ("" when there was no tip).
   */
  #whisper() {
    if (this.phase !== "customer" || this.#budgetOver || this.#outcome) return "";
    if (this.#interruptedThisReply) return "";
    // A caller whose customer is already calm enough for the shift to resolve is not stuck.
    if (this.#mood.mood <= RESOLVED_MOOD) return "";
    if (this.#tipsGiven.size >= supervisor.MAX_WHISPER_TIPS) return "";
    const rounds = this.#mood.rounds;
    if (rounds.length - this.#tipBaseTurns < 2) return "";
    if (rounds.slice(-2).some((round) => round.change < 0)) return "";
    const tipId = supervisor.nextWhisperTip(this.#mood.counted, this.#tipsGiven);
    if (!tipId) return "";
    this.#tipsGiven.add(tipId);
    this.#tipBaseTurns = rounds.length;
    // The reply's timer is done: the tip must not be taken for a first token.
    this.#turn = null;
    const text = supervisor.whisperText(tipId, this.#supervisorVoice);
    // Sent without `#speaker` changing: a barge-in over her reply that is still playing must still reach the customer.
    this.#lastTip = text;
    this.#emit(supervisor.VOICE, text, true);
    // Ids and counts only, never the words.
    logEvent("whisper_tip", { callId: this.#callId, tip: tipId, round: rounds.length });
    return text;
  }

  /**
   * The caller pressed a key. Only the star key during the debrief does anything: it asks to be forgotten.
   *
   * @param {unknown} digit
   */
  async onDtmf(digit) {
    if (digit === FORGET_KEY && this.phase === "debrief") await this.#forget();
  }

  /**
   * Deletes what the memory holds about the caller and says so, with a fixed line. This call's own shift is
   * not saved from now on, and one that is still being saved is finished first and then deleted with the rest.
   * While the supervisor is still speaking her debrief the request waits for the end of it.
   */
  async #forget() {
    this.#forgotten = true;
    const key = this.#plan.key;
    const memory = this.#memory;
    // The deletion is queued now, so a hang-up or a time-out before the confirmation cannot lose it.
    /** `null`: there is nothing stored for this caller to delete. */
    const clearing = key && memory ? this.#queueMemory(() => memory.forgetCaller(key)) : Promise.resolve(null);
    if (this.#debriefReplying) {
      this.#forgetPending = clearing;
      return;
    }
    await this.#confirmForget(clearing);
  }

  /**
   * Says what became of the deletion. The end timer does not run while the deletion is in flight, so `end`
   * cannot cut the confirmation off. The store's own time limit bounds the wait.
   *
   * @param {Promise<boolean | null>} clearing
   */
  async #confirmForget(clearing) {
    const hadEndTimer = this.#endTimer !== null;
    if (this.#endTimer) {
      this.#timers.clearTimeout(this.#endTimer);
      this.#endTimer = null;
    }
    const cleared = await clearing;
    if (this.phase !== "debrief") return;
    const key = this.#plan.key;
    if (cleared) logEvent("caller_forgotten", { callId: this.#callId, caller: key });
    const line = cleared === null ? supervisor.NOTHING_TO_FORGET_LINE : cleared ? supervisor.FORGOTTEN_LINE : supervisor.FORGET_FAILED_LINE;
    this.#speakFixed("supervisor", supervisor.VOICE, line);
    this.#closingText = `${this.#closingText} ${line}`;
    // `end` waits for the longer text now.
    if (hadEndTimer) this.#armEnd();
  }

  /**
   * Runs a memory operation after the ones before it. Never rejects: a failure is logged without content.
   *
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T | false>}
   */
  #queueMemory(work) {
    const run = this.#memoryWork.then(work);
    this.#memoryWork = run.then(
      () => {},
      (error) => logError("memory", error, { callId: this.#callId }),
    );
    return run.catch(() => false);
  }

  /** Saves the finished shift for a caller with a number, unless they asked to be forgotten. @param {import("./debrief.js").Evaluation} evaluation */
  #saveShift(evaluation) {
    const key = this.#plan.key;
    const memory = this.#memory;
    if (!key || !memory) return;
    const { customer } = this.#plan;
    // The case that was played is stored. A case other than the plan's customer (SCENARIO_FORCE) has no level: 1.
    const scenario = this.#scenario.id;
    const level = customer.scenario === scenario ? customer.level : 1;
    void this.#queueMemory(async () => {
      if (this.#forgotten) return false;
      return memory.recordShift(key, {
        scenario,
        outcome: evaluation.outcome,
        level,
        startMood: evaluation.startMood,
        endMood: evaluation.endMood,
        signals: evaluation.signals,
        tip: supervisor.tipIdFor(evaluation),
      });
    });
  }

  /**
   * The caller talked over what is being said. Goes to the character who spoke last.
   *
   * @param {string} heard The part that was played before the caller cut in.
   */
  onInterrupt(heard) {
    const speaker = this.#speaker;
    if (!speaker || this.phase === "briefing" || this.phase === "ended") return;
    // Whatever was playing stopped. A running reply restarts the timer when it ends; otherwise it starts now.
    this.#startSilenceTimer("");
    // The measured turn stays: an aborted reply sends no more tokens, and an interrupt that arrives before the
    // model request started (it may be meant for what was playing before) must not lose the reply's sample.
    if (speaker.role === "customer") {
      // Only the tip was talked over (what was heard is part of it): nothing of the customer's was cut.
      if (heard && this.#lastTip.includes(heard)) return;
      this.#interruptedThisReply = true;
      // Talking over the customer is a server-measured signal for her next turn.
      if (this.phase === "customer") this.#serverSignals.push("interrupted");
      if (!speaker.fixed) this.#customer.interrupt(heard);
    } else if (!speaker.fixed || this.phase === "debrief") {
      // In the debrief the code line follows her streamed reply at once, while Twilio may still be playing that
      // reply. So an interruption there still goes to her: her reply is cut to what was heard, and text that is
      // not part of it (the code line) leaves it unchanged.
      this.#supervisor.interrupt(heard);
    }
  }

  /** The call is over (the socket closed). */
  close() {
    this.phase = "ended";
    this.#generation++;
    this.#turn = null;
    this.#clearTimers();
    this.#customer.close();
    this.#supervisor.close();
  }

  /** @param {import("./mood.js").Outcome} outcome */
  async #finish(outcome) {
    this.#stopSilenceTimer();
    if (this.#budgetTimer) this.#timers.clearTimeout(this.#budgetTimer);
    this.#budgetTimer = null;
    this.phase = "debrief";
    this.#endedBy = outcome;
    this.#turn = null;
    this.#phaseChanged(outcome);
    const evaluation = evaluateShift(this.#mood, outcome, this.#character.TEMPERAMENT);
    this.#evaluation = evaluation;
    this.#reportToShift(() => this.#shift?.evaluated(evaluation));
    this.#saveShift(evaluation);
    // The customer's last words, from fixed lines: no model call.
    const lastLine = { walked_out: this.#character.WALK_OUT_LINE, timeout: this.#character.TIMEOUT_LINE, resolved: this.#character.RESOLVED_LINE }[outcome];
    this.#customerLastLine = lastLine;
    this.#speakFixed("customer", this.#character.VOICE, lastLine);

    this.#speaker = { voice: supervisor.VOICE, role: "supervisor", fixed: false };
    this.#debriefReplying = true;
    try {
      await this.#supervisor.respond(debriefRequest(evaluation, this.#character.NAME));
    } finally {
      this.#debriefReplying = false;
    }
    if (this.phase !== "debrief") return;
    if (this.#forgetPending) {
      const clearing = this.#forgetPending;
      this.#forgetPending = null;
      await this.#confirmForget(clearing);
    }
    if (this.phase !== "debrief") return;
    // The shift code is a fixed sentence, not part of the model's reply: a model may not read digits reliably.
    // It is not in the supervisor's history (no model produced it), and it is part of what `end` waits for.
    const codeLine = this.#shift ? supervisor.shiftCodeLine(this.#shift.code) : "";
    if (codeLine) {
      this.#speakFixed("supervisor", supervisor.VOICE, codeLine);
      this.#closingText = `${this.#closingText} ${codeLine}`;
    }
    this.#armEnd();
  }

  /** There is no event for "Twilio finished playing", so `end` waits for the estimated playback of what the supervisor said. */
  #armEnd() {
    this.#endTimer = this.#timers.setTimeout(() => {
      this.#endTimer = null;
      if (this.phase !== "debrief") return;
      this.phase = "ended";
      this.#phaseChanged();
      this.#endSent = true;
      this.#send({ type: "end" });
    }, this.#closingDelayMs(`${this.#customerLastLine} ${this.#closingText}`)); // Her last line plays first: `end` waits for both.
  }

  /**
   * The customer model's tokens, minus the stage line. One filter per reply: it is created by the
   * first token and ends with the reply's `last`.
   *
   * @param {string} token
   * @param {boolean} last
   */
  #customerSays(token, last) {
    if (!this.#filter) {
      // A reply that was cut off before its first token has nothing to filter and nothing to end.
      if (token === "" && last) return;
      this.#filter = createStageLineFilter({
        onSignals: (signals, wellFormed) => {
          // A turn in which nothing the caller did counts (only "okay"), by a valid stage line, with nothing measured by
          // the server, is an empty turn. The server decides that from the weights, not the model, so it cannot be talked
          // out of it, and a reported signal this customer does not weigh, or a calming one already used up, counts as
          // nothing too. The first empty turn in a row is free: answering one of her questions or one honest "are you
          // an AI?" also reports nothing. A missing, broken or cut-off stage line (a model slip, an abort, an error)
          // neither counts nor breaks the run.
          const late = this.#now() - this.#startedAt >= this.#lateFromMs;
          const counts = applyTurn(this.#mood, signals, { late, temperament: this.#character.TEMPERAMENT }).rounds.at(-1);
          const nothingCounted = (counts?.signals.length ?? 0) === 0 && this.#serverSignals.length === 0;
          if (!nothingCounted) this.#emptyTurns = 0;
          else if (wellFormed) this.#emptyTurns++;
          this.#applyTurn(nothingCounted && wellFormed && this.#emptyTurns >= 2 ? ["no_progress"] : signals);
        },
        say: (spoken, end) => this.#emit(this.#character.VOICE, spoken, end),
      });
    }
    const filter = this.#filter;
    if (last) this.#filter = null;
    filter.say(token, last);
  }

  /** @param {readonly string[]} signals What the customer model reported for the caller's last turn. */
  #applyTurn(signals) {
    const elapsedMs = this.#now() - this.#startedAt;
    this.#mood = applyTurn(this.#mood, [...signals, ...this.#serverSignals.splice(0)], {
      late: elapsedMs >= this.#lateFromMs,
      temperament: this.#character.TEMPERAMENT,
    });
    this.#outcome = outcomeOf(this.#mood, {
      elapsedMs,
      maxElapsedMs: this.#maxElapsedMs,
    });
    const round = this.#mood.rounds.at(-1);
    if (round) {
      this.#reportToShift(() =>
        this.#shift?.round({ round: this.#mood.turns, mood: this.#mood.mood, change: round.change, signals: [...round.signals] }),
      );
    }
  }

  /** The report is a side channel: whatever goes wrong in it must not touch the call. @param {() => void} report */
  #reportToShift(report) {
    try {
      report();
    } catch (error) {
      logError("shift_report", error, { callId: this.#callId });
    }
  }

  /**
   * @param {"customer" | "supervisor"} role
   * @param {Voice} voice
   * @param {string} text
   */
  #speakFixed(role, voice, text) {
    this.#speaker = { voice, role, fixed: true };
    this.#emit(voice, text, true);
  }

  /** @param {string} [outcome] */
  #phaseChanged(outcome) {
    logEvent("phase_changed", { callId: this.#callId, phase: this.phase, ...(outcome && { outcome }) });
  }

  /** One `turn_completed` line per measured reply. Replies that never spoke are not logged. @param {MeasuredTurn} turn */
  #logTurn(turn) {
    if (turn.logged || turn.latencyMs === null) return;
    turn.logged = true;
    logEvent("turn_completed", {
      callId: this.#callId,
      phase: "customer",
      latencyMs: turn.latencyMs,
      ...(turn.usage && { inputTokens: turn.inputTokens, outputTokens: turn.outputTokens }),
    });
  }

  /**
   * The structured evaluation of the shift: numbers, round numbers and signal names, no words of the call.
   * `null` until the debrief starts, and for calls that end another way (time limit, restart, hang-up).
   *
   * @returns {import("./debrief.js").Evaluation | null}
   */
  get evaluation() {
    return this.#evaluation;
  }

  /**
   * What the call log needs at the end: how the call ended and how many replies were measured.
   * `outcome` is the shift's result, `out_of_time` or `cut_off` when the time limits ended it, `silent` when the caller
   * never said a word, and `hung_up` otherwise.
   */
  summary() {
    return { outcome: this.#endedBy ?? "hung_up", turns: this.#turnCount };
  }

  /**
   * Sends one `text` message. The first of an utterance carries `lang`, which picks the voice.
   *
   * @param {Voice} voice
   * @param {string} token
   * @param {boolean} last
   */
  #emit(voice, token, last) {
    /** @type {Record<string, unknown>} */
    const message = { type: "text", token, last };
    // The customer's voice follows the mood the server computed, read when the utterance starts; the model never sees it.
    if (this.#utteranceStart) {
      message.lang = voice === this.#character.VOICE ? bandCode(voice.language, moodBand(this.#mood.mood, this.#voiceBands)) : voice.language;
    }
    if (this.#turn && this.#turn.latencyMs === null && token.trim() !== "") {
      this.#turn.latencyMs = this.#turn.timer.firstToken();
      // Counted at the first word, so a reply still running when the caller hangs up is counted too.
      this.#turnCount++;
    }
    this.#utteranceStart = last;
    this.#send(message);
    if (voice === this.#character.VOICE) {
      this.#customerUtterance += token;
      if (last) {
        this.#lastCustomerText = this.#customerUtterance;
        this.#customerUtterance = "";
      }
    }
  }
}
