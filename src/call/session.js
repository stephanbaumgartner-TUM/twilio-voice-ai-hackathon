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
import { chooseSignals, compareChanges, isRewindNo, isRewindYes, replayMood, textOfContent } from "./rewind.js";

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
//   rewind_offer  After the debrief the supervisor offers to replay the worst moment (docs/architecture.md, "Rewind"). A short
//             window takes the answer: key one or a spoken yes accepts, anything else that counts declines.
//   rewind    A new customer conversation, built from a copy of the history before the worst round, says that line again and
//             the caller answers once. The shift is never changed. Afterwards the session is back in `debrief` for the code.
//   ended     `end` was sent, or the call is over.

/** @typedef {"briefing" | "customer" | "debrief" | "rewind_offer" | "rewind" | "ended"} Phase */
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
 * @property {"customer" | "rewind"} phase Which part of the call the reply belongs to, for the log.
 */

/**
 * The replay of the worst moment while it runs. Never `#mood`: the shift's own state stays as it was.
 *
 * @typedef {object} Replay
 * @property {Conversation} conversation Its own history: a copy of the customer's up to the worst round.
 * @property {import("./mood.js").MoodState} mood
 * @property {import("./debrief.js").EvaluatedRound} worst
 * @property {import("./rewind.js").RoundRecord} record
 * @property {string} line The line she says again.
 * @property {import("./mood.js").Signal[]} serverSignals Measured since: an interruption of the replayed line or the reply.
 * @property {import("./mood.js").MoodState} startMood The state at the start: every new reply is scored from here, once.
 * @property {number} startEmptyTurns
 * @property {number} startedAt When the replay started.
 * @property {number} lineEndsAt Estimated end of the replayed line's playback.
 * @property {boolean} freshInterrupt The last `interrupted` signal came with no prompt after it yet (it may belong to a dropped input).
 * @property {number} emptyTurns
 * @property {number} unclear Unintelligible inputs in a row.
 * @property {number} generation
 * @property {boolean} replying
 * @property {boolean} replied Her reply was sent (whole or cut).
 * @property {number | null} secondChange The change of the replay turn, `null` until a valid stage line was counted.
 * @property {ReturnType<typeof createStageLineFilter> | null} filter
 */

/** Input this soon after the replay started is never an answer to her: it is the tail of the accepting answer. */
const REPLAY_GRACE_MS = 1500;
/** Pending answer to the rewind offer. */
const REWIND_PHASES = new Set(["rewind_offer", "rewind"]);
/** The phases in which the debrief's own rules apply: forget requests, the shift code, `end`. */
const DEBRIEF_PHASES = new Set(["debrief", "rewind_offer", "rewind"]);
/** A debrief is about this many words at most; the offer decision is made before it is spoken. */
const ASSUMED_CLOSING = "word ".repeat(60);
/**
 * The rewind settings of a session that is given none: off. The service passes `config.rewind` (`REWIND`, default on),
 * so only a session built by hand, as in many tests, runs without it.
 */
export const DEFAULT_REWIND = { enabled: false, offerMs: 7000, replayMs: 40_000 };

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
  /** A confirmation of a deletion is being awaited: a second request is ignored. */
  #forgetConfirming = false;
  /** When the debrief started to be spoken (her last line), the start of the estimate for the offer. */
  #debriefStartedAt = 0;
  /** When the offer line is estimated to start playing. */
  #offerStartsAt = 0;
  /** A yes or key one came while the offer was playing, before the window opened: applied when it opens. */
  #offerEarlyYes = false;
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
  /** The rewind settings (`REWIND`, `REWIND_OFFER_MS`, `REWIND_REPLAY_MS`). */
  #rewindSettings;
  /** The caller dialled from a browser (`From` starts with `client:`): no keypad. */
  #browserCaller;
  /** What each customer round needs to be replayed, one per round of `#mood.rounds` (see `RoundRecord`). @type {import("./rewind.js").RoundRecord[]} */
  #roundRecords = [];
  /** The options of the customer conversation without seed and callbacks: the replay conversation gets the same prompt, model and tools. */
  #customerBase;
  /** What the offer needs: the worst round, its record, the history before it and the line to say again. @type {{ worst: import("./debrief.js").EvaluatedRound, record: import("./rewind.js").RoundRecord, prefix: import("@anthropic-ai/sdk").Anthropic.MessageParam[], line: string } | null} */
  #rewindPlan = null;
  /** Whether the offer was made and the window is the phase `rewind_offer`'s (the offer was spoken). */
  #offerOpen = false;
  /** @type {NodeJS.Timeout | null} */
  #offerOpenTimer = null;
  /** @type {NodeJS.Timeout | null} */
  #offerCloseTimer = null;
  /** @type {Replay | null} */
  #rewind = null;
  /** Whether `rewind_finished` was logged: it is logged once per call. */
  #rewindLogged = false;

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
   * @param {{ enabled: boolean, offerMs: number, replayMs: number }} [options.rewind] The rewind after the debrief (`REWIND`, `REWIND_OFFER_MS`,
   *   `REWIND_REPLAY_MS`): whether it is offered, how long the offer waits for an answer, and how much time the call must have left for the replay.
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
    rewind = DEFAULT_REWIND,
    shift,
    plan = firstTimePlan(call.from),
    memory = null,
    scenario = lateDelivery,
  }) {
    this.#supervisorVoice = supervisorVoice;
    this.#rewindSettings = rewind;
    this.#browserCaller = typeof call.from === "string" && call.from.startsWith("client:");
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
    // The prompt and the opening line are chosen here, once, from the case and the result of the last shift with her.
    const { seed, ...character } = customerCharacter(scenario, previous);
    this.#customerBase = {
      ...character,
      client,
      call,
      // The stage line is never spoken: a reply that is nothing but a stage line gets her fixed line.
      spokenText: spokenPart,
      onUsage: (/** @type {{ inputTokens: number, outputTokens: number }} */ { inputTokens, outputTokens }) => {
        const turn = this.#turn;
        if (!turn) return;
        turn.usage = true;
        turn.inputTokens += inputTokens;
        turn.outputTokens += outputTokens;
      },
    };
    this.#customer = new Conversation({
      ...this.#customerBase,
      seed,
      say: (token, last) => this.#customerSays(token, last),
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
    this.#abandonRewind(reason === "out_of_time" || reason === "restart" ? reason : "hung_up");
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
    this.#abandonRewind("out_of_time");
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
    for (const timer of [this.#endTimer, this.#budgetTimer, this.#closingTimer, this.#hardTimer, this.#silenceTimer, this.#offerOpenTimer, this.#offerCloseTimer]) {
      if (timer) this.#timers.clearTimeout(timer);
    }
    this.#endTimer = this.#budgetTimer = this.#closingTimer = this.#hardTimer = this.#silenceTimer = null;
    this.#offerOpenTimer = this.#offerCloseTimer = null;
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
    this.#applyTurn(["silence"], { userIndex: null, emptyTurns: this.#emptyTurns });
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
    if (DEBRIEF_PHASES.has(this.phase) && asksToBeForgotten(text)) {
      await this.#forget();
      return;
    }
    if (this.phase === "rewind_offer") {
      this.#onOfferPrompt(text);
      return;
    }
    if (this.phase === "rewind") {
      await this.#onReplayPrompt(text);
      return;
    }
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
      phase: "customer",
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
   * The caller pressed a key. The star key during the debrief (and the rewind offer and replay) asks to be forgotten. While the
   * rewind offer is open, key one accepts it and any other key declines it.
   *
   * @param {unknown} digit
   */
  async onDtmf(digit) {
    if (digit === FORGET_KEY && DEBRIEF_PHASES.has(this.phase)) {
      await this.#forget();
      return;
    }
    if (this.phase === "rewind_offer" && typeof digit === "string" && digit !== "") {
      if (this.#offerOpen) {
        if (digit === "1") this.#startReplay();
        else this.#declineOffer();
      } else if (digit === "1" && this.#now() >= this.#offerStartsAt) {
        this.#offerEarlyYes = true;
      }
    }
    // A key press while the replayed line is still playing is the tail of the accepting answer, not an answer to her.
    if (this.phase === "rewind" && this.#rewind && this.#now() < this.#rewind.lineEndsAt) this.#dropFreshInterrupt(this.#rewind);
  }

  /**
   * Deletes what the memory holds about the caller and says so, with a fixed line. This call's own shift is
   * not saved from now on, and one that is still being saved is finished first and then deleted with the rest.
   * While the supervisor is still speaking her debrief the request waits for the end of it.
   */
  async #forget() {
    // A confirmation is already on its way (or waits for the end of the debrief): a second request adds nothing.
    if (this.#forgetPending || this.#forgetConfirming) return;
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
    // A request during the rewind offer or the replay ends the rewind: the confirmation, the code and `end` follow.
    const inRewind = REWIND_PHASES.has(this.phase);
    if (inRewind) this.#leaveRewind(this.phase === "rewind" ? "forgotten" : "declined");
    await this.#confirmForget(clearing);
    if (inRewind) this.#speakCode();
  }

  /**
   * Says what became of the deletion. The end timer does not run while the deletion is in flight, so `end`
   * cannot cut the confirmation off. The store's own time limit bounds the wait.
   *
   * @param {Promise<boolean | null>} clearing
   */
  async #confirmForget(clearing) {
    this.#forgetConfirming = true;
    try {
      await this.#confirmForgetInner(clearing);
    } finally {
      this.#forgetConfirming = false;
    }
  }

  /** @param {Promise<boolean | null>} clearing */
  async #confirmForgetInner(clearing) {
    const hadEndTimer = this.#endTimer !== null;
    if (this.#endTimer) {
      this.#timers.clearTimeout(this.#endTimer);
      this.#endTimer = null;
    }
    const cleared = await clearing;
    if (!DEBRIEF_PHASES.has(this.phase)) return;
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
    if (this.phase === "rewind") {
      this.#onReplayInterrupt(speaker, heard);
      return;
    }
    // The measured turn stays: an aborted reply sends no more tokens, and an interrupt that arrives before the
    // model request started (it may be meant for what was playing before) must not lose the reply's sample.
    if (speaker.role === "customer") {
      // Only the tip was talked over (what was heard is part of it): nothing of the customer's was cut.
      if (heard && this.#lastTip.includes(heard)) return;
      this.#interruptedThisReply = true;
      // Talking over the customer is a server-measured signal for her next turn.
      if (this.phase === "customer") this.#serverSignals.push("interrupted");
      if (!speaker.fixed) this.#customer.interrupt(heard);
    } else if (!speaker.fixed || this.phase === "debrief" || this.phase === "rewind_offer") {
      // In the debrief the code line follows her streamed reply at once, while Twilio may still be playing that
      // reply. So an interruption there still goes to her: her reply is cut to what was heard, and text that is
      // not part of it (the code line) leaves it unchanged.
      this.#supervisor.interrupt(heard);
    }
  }

  /** The call is over (the socket closed). */
  close() {
    this.#abandonRewind("hung_up");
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
    this.#debriefStartedAt = this.#now();
    this.#speakFixed("customer", this.#character.VOICE, lastLine);

    // Whether the rewind offer is going to follow is told to her as one fact in the request, so her closing does not say goodbye.
    // It is decided again once her closing is known; an offer only follows if both say yes.
    const expected = this.#rewindDecision(ASSUMED_CLOSING); // with `REWIND=off` the request is as it was before the rewind existed
    this.#speaker = { voice: supervisor.VOICE, role: "supervisor", fixed: false };
    this.#debriefReplying = true;
    try {
      await this.#supervisor.respond(debriefRequest(evaluation, this.#character.NAME, this.#rewindSettings.enabled ? expected === null : undefined));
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
    const reason = expected === null ? this.#rewindDecision(this.#closingText) : expected;
    logEvent("rewind_offered", { callId: this.#callId, offered: reason === null, ...(reason !== null && { reason }) });
    if (reason === null) {
      this.#offerRewind();
      return;
    }
    this.#rewindPlan = null;
    this.#reportToShift(() => this.#shift?.rewindSettled?.());
    this.#speakCode();
  }

  /**
   * The shift code is a fixed sentence, not part of the model's reply: a model may not read digits reliably.
   * It is not in the supervisor's history (no model produced it), and it is part of what `end` waits for. It comes last.
   */
  #speakCode() {
    if (this.phase !== "debrief") return;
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
      if (!DEBRIEF_PHASES.has(this.phase)) return;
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
          // (`chooseSignals`, src/call/rewind.js, holds that rule: the replay of the worst moment uses it as well.)
          const emptyBefore = this.#emptyTurns;
          const chosen = chooseSignals({
            state: this.#mood,
            signals,
            wellFormed,
            serverCount: this.#serverSignals.length,
            emptyTurns: emptyBefore,
            late: this.#now() - this.#startedAt >= this.#lateFromMs,
            temperament: this.#character.TEMPERAMENT,
          });
          this.#emptyTurns = chosen.emptyTurns;
          // The user message this round answers is the last one now: the reply is not in the history yet (or was cut, which comes after it).
          this.#applyTurn(chosen.signals, { userIndex: this.#customer.messages.findLastIndex((message) => message.role === "user"), emptyTurns: emptyBefore });
        },
        say: (spoken, end) => this.#emit(this.#character.VOICE, spoken, end),
      });
    }
    const filter = this.#filter;
    if (last) this.#filter = null;
    filter.say(token, last);
  }

  /**
   * @param {readonly string[]} signals What the customer model reported for the caller's last turn.
   * @param {{ userIndex: number | null, emptyTurns: number }} record What the rewind needs to replay this round: the user message it
   *   answers (`null` for a silence) and the no-progress counter before it.
   */
  #applyTurn(signals, record) {
    const elapsedMs = this.#now() - this.#startedAt;
    const late = elapsedMs >= this.#lateFromMs;
    this.#mood = applyTurn(this.#mood, [...signals, ...this.#serverSignals.splice(0)], {
      late,
      temperament: this.#character.TEMPERAMENT,
    });
    this.#roundRecords.push({ userIndex: record.userIndex !== null && record.userIndex >= 0 ? record.userIndex : null, late, emptyTurns: record.emptyTurns });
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

  // ---- The rewind: after the debrief the caller may play the worst moment once more (docs/architecture.md, "Rewind").

  /** The offer line for this caller: a phone caller may press a key, a browser caller (`/call`) has no keypad. */
  #offerLine() {
    return this.#browserCaller ? supervisor.REWIND_OFFER_BROWSER_LINE : supervisor.REWIND_OFFER_PHONE_LINE;
  }

  /**
   * Whether the rewind can be offered, and if not, why. Builds the plan (worst round, its record, the history before it) when it can.
   *
   * @param {string} closing What the supervisor said as her closing, or an assumed one before she said it.
   * @returns {"off" | "forgotten" | "no_worst_round" | "silence_round" | "time" | null} `null`: offer it.
   */
  #rewindDecision(closing) {
    this.#rewindPlan = null;
    if (!this.#rewindSettings.enabled) return "off";
    // A caller who asked to be forgotten during the debrief goes straight to the code.
    if (this.#forgotten) return "forgotten";
    const worst = this.#evaluation?.worstRound;
    if (!worst) return "no_worst_round";
    if (worst.silence) return "silence_round";
    const record = this.#roundRecords[worst.round - 1];
    const prefix = record && record.userIndex !== null ? this.#customer.messages.slice(0, record.userIndex) : [];
    const last = prefix.at(-1);
    const line = last?.role === "assistant" ? spokenPart(textOfContent(last.content)).trim() : "";
    // No history position (or nothing to say again) means there is no moment to go back to.
    if (!record || !line) return "no_worst_round";
    if (this.#maxCallMs > 0) {
      const lastLine = this.#customerLastLine;
      const codeLine = this.#shift ? supervisor.shiftCodeLine(this.#shift.code) : "";
      const needed =
        this.#now() - this.#startedAt +
        this.#closingDelayMs(`${lastLine} ${closing}`) +
        this.#closingDelayMs(this.#offerLine()) +
        this.#rewindSettings.offerMs +
        this.#rewindSettings.replayMs +
        (codeLine ? this.#closingDelayMs(codeLine) : 0);
      if (needed > this.#maxCallMs - this.#closingLeadMs) return "time";
    }
    this.#rewindPlan = { worst, record, prefix: structuredClone(prefix), line };
    return null;
  }

  /** The offer: a fixed line instead of the code. The window for the answer opens when it has been played. */
  #offerRewind() {
    this.phase = "rewind_offer";
    this.#phaseChanged();
    this.#offerOpen = false;
    this.#offerEarlyYes = false;
    const line = this.#offerLine();
    // Her last line and the closing play first (each under its own cap, as in the time check), then the offer line. Measured from
    // when the debrief began to be spoken, not from the end of her stream, so the window cannot open late.
    const beforeOfferMs = this.#closingDelayMs(`${this.#customerLastLine} ${this.#closingText}`);
    const offerMs = this.#closingDelayMs(line);
    this.#offerStartsAt = this.#debriefStartedAt + beforeOfferMs;
    this.#speakFixed("supervisor", supervisor.VOICE, line);
    this.#closingText = `${this.#closingText} ${line}`;
    // Prompts before the offer line plays are ignored, so "mhm" to the feedback cannot accept an offer that was not heard yet.
    const playMs = Math.max(0, this.#debriefStartedAt + beforeOfferMs + offerMs - this.#now());
    if (playMs <= 0) this.#openOffer();
    else this.#offerOpenTimer = this.#timers.setTimeout(() => this.#openOffer(), playMs);
  }

  #openOffer() {
    this.#offerOpenTimer = null;
    if (this.phase !== "rewind_offer") return;
    this.#offerOpen = true;
    if (this.#offerEarlyYes) {
      this.#offerEarlyYes = false;
      this.#startReplay();
      return;
    }
    this.#offerCloseTimer = this.#timers.setTimeout(() => this.#declineOffer(), this.#rewindSettings.offerMs);
  }

  /** A prompt during the offer. Only a yes (accepts) or a no (declines) counts; anything else is ignored. @param {string} text */
  #onOfferPrompt(text) {
    if (typeof text !== "string") return;
    if (!this.#offerOpen) {
      // The offer line is playing: a yes now is the answer to it, kept until the window opens. Before it, only feedback is heard.
      if (isRewindYes(text) && this.#now() >= this.#offerStartsAt) this.#offerEarlyYes = true;
      return;
    }
    if (isRewindYes(text)) this.#startReplay();
    else if (isRewindNo(text)) this.#declineOffer();
  }

  /** No, another key, or no answer: the code follows at once. */
  #declineOffer() {
    if (this.phase !== "rewind_offer") return;
    this.#leaveRewind("declined");
    this.#speakCode();
  }

  #clearOfferTimers() {
    for (const timer of [this.#offerOpenTimer, this.#offerCloseTimer]) if (timer) this.#timers.clearTimeout(timer);
    this.#offerOpenTimer = this.#offerCloseTimer = null;
  }

  /**
   * Ends the offer or the replay without a comparison and goes back to the debrief phase, where the code is spoken. Everything that was
   * played so far is not waited for again by `end`. Logs `rewind_finished` and tells the shift report.
   *
   * @param {string} verdict `declined` (the offer) or `forgotten` (the replay).
   */
  #leaveRewind(verdict) {
    const rw = this.#rewind;
    // The replayed line and the reply play first; the offer, the window and the debrief are over once the window is open.
    const played = this.#offerOpen || rw !== null;
    // What of her reply was already sent (a streaming reply is cut by the close below).
    const sent = this.#customerUtterance;
    this.#finishReplay(rw, verdict, null);
    this.phase = "debrief";
    this.#phaseChanged();
    if (played) {
      this.#closingText = "";
      this.#customerLastLine = rw ? (rw.replied ? this.#lastCustomerText : sent.trim() !== "" ? sent : rw.line) : "";
    }
  }

  /**
   * The common end of the offer and of the replay: timers off, replay conversation closed, `rewind_finished` logged once, the shift report told.
   *
   * @param {Replay | null} rw
   * @param {string} verdict
   * @param {number | null} secondChange
   */
  #finishReplay(rw, verdict, secondChange) {
    this.#clearOfferTimers();
    this.#offerOpen = false;
    this.#offerEarlyYes = false;
    this.#rewindPlan = null;
    this.#stopSilenceTimer();
    // Closed before it is dropped: a reply that is still running ends with an empty last token, so the next utterance starts with `lang`.
    rw?.conversation.close();
    this.#rewind = null;
    this.#turn = null;
    if (!this.#rewindLogged) {
      this.#rewindLogged = true;
      logEvent("rewind_finished", { callId: this.#callId, secondChange, verdict });
    }
    if (rw) {
      const result = { round: rw.worst.round, firstChange: rw.worst.change, secondChange, verdict };
      this.#reportToShift(() => this.#shift?.rewind?.(result));
    } else {
      // The offer ended without a replay: no comparison will come.
      this.#reportToShift(() => this.#shift?.rewindSettled?.());
    }
  }

  /** The call ends while the offer or the replay is on (hang-up, out of time, hard limit, restart). @param {"hung_up" | "out_of_time" | "restart"} verdict */
  #abandonRewind(verdict) {
    if (!REWIND_PHASES.has(this.phase)) return;
    this.#generation++;
    this.#finishReplay(this.#rewind, verdict, null);
  }

  /** Accepted: a new customer conversation from the history before the worst round says that line again. */
  #startReplay() {
    const plan = this.#rewindPlan;
    if (this.phase !== "rewind_offer" || !plan) return;
    this.#clearOfferTimers();
    this.#offerOpen = false;
    this.#offerEarlyYes = false;
    this.#rewindPlan = null;
    // The debrief and the offer have been played: `end` waits only for what is spoken from here on.
    this.#closingText = "";
    this.#customerLastLine = "";
    const conversation = Conversation.fromHistory(plan.prefix, { ...this.#customerBase, say: (token, last) => this.#replaySays(token, last) });
    const startMood = replayMood(this.#mood, plan.worst);
    const startedAt = this.#now();
    /** @type {Replay} */
    const replay = {
      conversation,
      mood: startMood,
      startMood,
      startEmptyTurns: plan.record.emptyTurns,
      startedAt,
      lineEndsAt: startedAt + this.#closingDelayMs(plan.line),
      freshInterrupt: false,
      worst: plan.worst,
      record: plan.record,
      line: plan.line,
      serverSignals: [],
      emptyTurns: plan.record.emptyTurns,
      unclear: 0,
      generation: 0,
      replying: false,
      replied: false,
      secondChange: null,
      filter: null,
    };
    this.#rewind = replay;
    this.phase = "rewind";
    this.#phaseChanged();
    logEvent("rewind_started", { callId: this.#callId, round: plan.worst.round, moodBefore: plan.worst.moodBefore, firstChange: plan.worst.change });
    this.#speakFixed("customer", this.#character.VOICE, plan.line);
    this.#startReplaySilenceTimer(plan.line);
  }

  /**
   * The replay's reply tokens, minus the stage line: its own filter, scored on the replay's mood and never on the shift's.
   *
   * @param {string} token
   * @param {boolean} last
   */
  #replaySays(token, last) {
    const rw = this.#rewind;
    if (!rw) return;
    if (!rw.filter) {
      if (token === "" && last) return;
      const generation = rw.generation;
      rw.filter = createStageLineFilter({
        // A superseded reply (a newer prompt took over) scores nothing.
        onSignals: (signals, wellFormed) => {
          if (generation === rw.generation) this.#scoreReplay(rw, signals, wellFormed);
        },
        say: (spoken, end) => this.#emit(this.#character.VOICE, spoken, end),
      });
    }
    const filter = rw.filter;
    if (last) rw.filter = null;
    filter.say(token, last);
  }

  /**
   * Counts the replay turn exactly as the first time: the same rule for empty turns, the weighting of the round that is replayed.
   * Its change is only known when the stage line was valid.
   *
   * @param {Replay} rw
   * @param {readonly string[]} signals
   * @param {boolean} wellFormed
   */
  #scoreReplay(rw, signals, wellFormed) {
    const temperament = this.#character.TEMPERAMENT;
    const chosen = chooseSignals({
      state: rw.mood,
      signals,
      wellFormed,
      serverCount: rw.serverSignals.length,
      emptyTurns: rw.emptyTurns,
      late: rw.record.late,
      temperament,
    });
    rw.emptyTurns = chosen.emptyTurns;
    rw.mood = applyTurn(rw.mood, [...chosen.signals, ...rw.serverSignals.splice(0)], { late: rw.record.late, temperament });
    rw.secondChange = wellFormed ? (rw.mood.rounds.at(-1)?.change ?? null) : null;
  }

  /** One timer after the replayed line has played: the caller who says nothing ends the replay, with no nudge. @param {string} text */
  #startReplaySilenceTimer(text) {
    this.#stopSilenceTimer();
    const rw = this.#rewind;
    if (this.#silenceMs <= 0 || this.phase !== "rewind" || !rw || rw.replying) return;
    this.#silenceTimer = this.#timers.setTimeout(() => {
      this.#silenceTimer = null;
      if (this.phase === "rewind" && this.#rewind === rw && !rw.replying) this.#concludeReplay("silence");
    }, estimateSpeechMs(text) + this.#silenceMs);
  }

  /** @param {string} text */
  async #onReplayPrompt(text) {
    const rw = this.#rewind;
    if (!rw || typeof text !== "string") return;
    // The tail of the accepting answer ("yes" plus key one, "yes, one"): the replayed line is still playing, or the replay has just
    // begun. It is not an answer to her, and its interruption does not count.
    const sinceStartMs = this.#now() - rw.startedAt;
    if (sinceStartMs < REPLAY_GRACE_MS || (this.#now() < rw.lineEndsAt && (isRewindYes(text)))) {
      this.#dropFreshInterrupt(rw);
      return;
    }
    if (isUnintelligible(text)) {
      // She asks once in role to repeat; a second unclear input in a row counts as silence.
      if (rw.replying) return;
      this.#stopSilenceTimer();
      this.#turn = null;
      if (++rw.unclear >= 2) {
        this.#concludeReplay("silence");
        return;
      }
      this.#speakFixed("customer", this.#character.VOICE, this.#character.REPEAT_LINE);
      this.#startReplaySilenceTimer(this.#character.REPEAT_LINE);
      return;
    }
    rw.freshInterrupt = false;
    this.#stopSilenceTimer();
    rw.unclear = 0;
    const generation = ++rw.generation;
    // One turn is scored from the start state: a reply that was superseded leaves nothing behind.
    rw.mood = rw.startMood;
    rw.emptyTurns = rw.startEmptyTurns;
    rw.secondChange = null;
    this.#speaker = { voice: this.#character.VOICE, role: "customer", fixed: false };
    /** @type {MeasuredTurn} */
    const turn = { timer: this.#latency.startTurn(), latencyMs: null, inputTokens: 0, outputTokens: 0, usage: false, logged: false, phase: "rewind" };
    this.#turn = turn;
    rw.replying = true;
    const current = () => generation === rw.generation && this.#rewind === rw && this.phase === "rewind";
    try {
      await rw.conversation.respond(withMoodNote(rw.mood.mood, text));
      this.#logTurn(turn);
      // A newer prompt took over this reply, or the call ended meanwhile.
      if (!current()) return;
      rw.replying = false;
      rw.replied = true;
      await this.#concludeReplay(compareChanges(rw.worst.change, rw.secondChange));
    } catch (error) {
      logError("call_flow", error, { callId: this.#callId });
      if (!current()) return;
      rw.replying = false;
      await this.#concludeReplay("unknown");
    }
  }

  /**
   * The caller talked over the replayed line or her reply. It counts as `interrupted` for the replay turn only, and a running reply is
   * cut to what was heard in the replay conversation, never in the customer's.
   *
   * @param {{ role: "customer" | "supervisor", fixed: boolean }} speaker
   * @param {string} heard
   */
  #onReplayInterrupt(speaker, heard) {
    const rw = this.#rewind;
    if (!rw || speaker.role !== "customer") return;
    rw.serverSignals.push("interrupted");
    // Talking over her replayed line may be the tail of the accepting answer: if the prompt that follows is dropped, so is this.
    rw.freshInterrupt = speaker.fixed;
    if (!speaker.fixed) rw.conversation.interrupt(heard);
    else this.#startReplaySilenceTimer("");
  }

  /** Takes back the `interrupted` signal that came with an input that was dropped. @param {Replay} rw */
  #dropFreshInterrupt(rw) {
    if (!rw.freshInterrupt) return;
    rw.freshInterrupt = false;
    const index = rw.serverSignals.lastIndexOf("interrupted");
    if (index >= 0) rw.serverSignals.splice(index, 1);
  }

  /**
   * The replay is over: one supervisor line by verdict, then the code. Back in the debrief phase, which waits for the end.
   *
   * @param {"better" | "same" | "worse" | "unknown" | "silence"} verdict
   */
  #concludeReplay(verdict) {
    const rw = this.#rewind;
    if (this.phase !== "rewind" || !rw) return;
    const known = verdict === "better" || verdict === "same" || verdict === "worse";
    this.#finishReplay(rw, verdict, known ? rw.secondChange : null);
    this.phase = "debrief";
    this.#phaseChanged();
    // Her reply is still being played when the comparison is spoken, so `end` waits for it too, but not for the debrief again.
    this.#customerLastLine = rw.replied ? this.#lastCustomerText : rw.line;
    const line = supervisor.REWIND_LINES[verdict];
    this.#speakFixed("supervisor", supervisor.VOICE, line);
    this.#closingText = line;
    this.#speakCode();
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
      phase: turn.phase,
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
      // During the replay it is the replay's mood: her line in the mood before the worst round, her reply in the mood after it.
      const mood = this.phase === "rewind" && this.#rewind ? this.#rewind.mood.mood : this.#mood.mood;
      message.lang = voice === this.#character.VOICE ? bandCode(voice.language, moodBand(mood, this.#voiceBands)) : voice.language;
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
