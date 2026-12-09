// @ts-check
import { CallSession } from "./call/session.js";
import { callerKey, logError, logEvent, shortSid } from "./log.js";

/** At most one `call_rejected` line per this time, so made-up call SIDs cannot fill the log. */
export const REJECTION_LOG_INTERVAL_MS = 60_000;

/**
 * Logs sockets that were refused at `setup`, at most one line per interval. A line carries the number of
 * refusals left out since the previous one (same pattern as the signature check's mismatch lines).
 *
 * @param {object} [options]
 * @param {() => number} [options.now] Clock in milliseconds. Tests inject a fake one.
 * @param {number} [options.intervalMs] 0: one line per refusal.
 * @returns {(callSid: unknown) => void}
 */
export function createRejectionLog({ now = Date.now, intervalMs = REJECTION_LOG_INTERVAL_MS } = {}) {
  /** @type {number | null} */
  let loggedAt = null;
  let suppressed = 0;
  return (callSid) => {
    const time = now();
    if (loggedAt !== null && time - loggedAt < intervalMs) {
      suppressed += 1;
      return;
    }
    logEvent("call_rejected", { callId: shortSid(callSid), reason: "not admitted", ...(suppressed > 0 && { suppressed }) }, "warn");
    loggedAt = time;
    suppressed = 0;
  };
}

/**
 * Speaks the ConversationRelay WebSocket protocol for one call: Twilio sends
 * the caller's speech as text, we answer with text tokens for Twilio to speak.
 * What is said, and by whom, is decided by the call session (src/call/session.js).
 * Message reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 *
 * @param {import("ws").WebSocket} socket
 * @param {ConstructorParameters<typeof CallSession>[0]["client"]} client
 * @param {Partial<Pick<ConstructorParameters<typeof CallSession>[0], "now" | "closingDelayMs" | "maxElapsedMs" | "maxCallMs" | "closingLeadMs" | "timers" | "silenceMs">>} [sessionOptions]
 * @param {{ admit?: (callSid: unknown) => boolean, onClose?: (callSid: unknown, summary?: { outcome: string, turns: number }) => void, onRejected?: (callSid: unknown) => void, startShift?: (from: unknown) => import("./shift/reports.js").ShiftTracker, startCall?: (callSid: unknown, from: unknown) => { plan: import("./call/plan.js").CallPlan, memory: import("./memory/store.js").MemoryStore | null } }} [hooks]
 *   The limits (src/limits.js) decide in `admit` whether a call may connect (without the hook every `setup` is
 *   accepted) and learn in `onClose` that it ended. A rejected `setup` never reaches `onClose`; it is reported to
 *   `onRejected` (default: one unthrottled `call_rejected` line). `startShift` opens the call's shift report (src/shift/)
 *   when the session starts; the session feeds it and speaks its code. `startCall` gives the session the plan /twiml made
 *   for the call (customer, caller key, greeting) and the caller memory.
 *
 *   A failure while one message is handled ends only this call: it is logged without content, Twilio gets `end`,
 *   the socket is closed, and `onClose` runs at once (exactly once for an admitted call).
 * @returns {{ endForRestart: () => boolean, end: () => void }} `endForRestart`: the server is shutting down. A running call hears a
 *   spoken sentence and then gets `end`, instead of a dead line. Returns true for every socket with a call session,
 *   also one that is already saying goodbye, so the caller can wait for the playback. A socket without a session
 *   only gets `end` (false). `end`: hands the call back to Twilio with an `end` message unless one went out already.
 */
export function handleRelaySocket(socket, client, sessionOptions = {}, hooks = {}) {
  /** @type {CallSession | null} */
  let session = null;
  /** The shift report of this call, started with the session. @type {import("./shift/reports.js").ShiftTracker | undefined} */
  let shift;
  let callTag = "unknown";
  /** @type {unknown} */
  let callSid;
  /** Set once a `setup` was rejected: the socket is closing and nothing else on it is looked at. */
  let rejected = false;
  /** Set once handling a message failed: the call is over and nothing else on the socket is looked at. */
  let failed = false;
  /** Set once a `setup` was accepted. Only such a socket reports its end, even if no session came of it. */
  let admitted = false;
  /** An `end` message went out: the call is handed back to Twilio and must not be handed back again. */
  let endSent = false;
  /** The end of the call was handled (session closed, `onClose` called). Happens once. */
  let finished = false;

  /** @param {Record<string, unknown>} message */
  const send = (message) => {
    if (socket.readyState !== socket.OPEN) return;
    if (message.type === "end") endSent = true;
    socket.send(JSON.stringify(message));
  };

  /** Closes the socket, and drops it if the other side does not answer the close handshake. @param {number} code @param {string} reason */
  const closeSocket = (code, reason) => {
    socket.close(code, reason);
    setTimeout(() => socket.terminate(), 2_000).unref();
  };

  /** The call is over, however it came to be: free what it holds. Safe to call twice. */
  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      session?.close();
    } catch (error) {
      logError("relay", error, { callId: callTag });
    }
    // A call that ended without a debrief still closes its report, with how it ended.
    try {
      shift?.close(session?.summary().outcome ?? "hung_up");
    } catch (error) {
      logError("relay", error, { callId: callTag });
    }
    if (!admitted) return;
    // The call's `call_ended` line is written by the limits (src/limits.js), which know the minutes.
    try {
      hooks.onClose?.(callSid, session?.summary());
    } catch (error) {
      logError("relay", error, { callId: callTag });
    }
  };

  /**
   * Handling one message threw. The failure belongs to this call: log its kind (never its message, which can
   * quote the caller), hand the call back to Twilio with `end` (documented: "End the session and return control
   * of the call to Twilio"), close the socket and release the call's slot.
   *
   * @param {unknown} error
   */
  const failCall = (error) => {
    if (failed) return;
    failed = true;
    try {
      logError("relay", error, { callId: callTag });
    } catch {
      // The log must not be what stops the cleanup.
    }
    try {
      send({ type: "end" });
      closeSocket(1011, "Internal error");
    } catch {
      // The socket is gone already.
    }
    finish();
  };

  socket.on("message", (data) => {
    if (rejected || failed) return;
    try {
      handleMessage(data);
    } catch (error) {
      failCall(error);
    }
  });

  /** @param {import("ws").RawData} data */
  function handleMessage(data) {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      logEvent("message_ignored", { reason: "not JSON" }, "warn");
      return;
    }
    if (message === null || typeof message !== "object") {
      logEvent("message_ignored", { reason: "not a JSON object" }, "warn");
      return;
    }

    switch (message.type) {
      case "setup":
        // Twilio sends one setup per call and socket. A second one changes nothing.
        if (session) {
          logEvent("message_ignored", { callId: callTag, reason: "second setup" }, "warn");
          break;
        }
        if (hooks.admit && !hooks.admit(message.callSid)) {
          // Not a call that /twiml admitted, or one that is already connected: no session, no model request.
          // The counters of a running call with this SID stay as they are, so this socket never reaches onClose.
          rejected = true;
          (hooks.onRejected ?? createRejectionLog({ intervalMs: 0 }))(message.callSid);
          closeSocket(1008, "Call not admitted");
          break;
        }
        admitted = true;
        callSid = message.callSid;
        callTag = shortSid(message.callSid);
        logEvent("call_started", { callId: callTag, caller: callerKey(message.from) });
        shift = hooks.startShift?.(message.from);
        session = new CallSession({
          ...sessionOptions,
          ...(shift && { shift }),
          client,
          send,
          hangUp: () => closeSocket(1000, "Maximum call duration"),
          call: { callSid: message.callSid, from: message.from, to: message.to },
          ...hooks.startCall?.(message.callSid, message.from),
        });
        session.start();
        break;
      case "prompt":
        // With partialPrompts enabled Twilio also sends unfinished transcripts; wait for the final one.
        if (message.last === false) break;
        // Only text is a prompt. Anything else (a number, an object, nothing, blank text) never reaches the history.
        if (typeof message.voicePrompt !== "string" || message.voicePrompt.trim() === "") {
          logEvent("message_ignored", { callId: callTag, reason: "prompt without text" }, "warn");
          break;
        }
        logEvent("prompt_received", { callId: callTag }, "debug");
        // The session catches what goes wrong inside a turn; this catches what escapes it.
        session?.onPrompt(message.voicePrompt).catch(failCall);
        break;
      case "interrupt":
        logEvent("caller_interrupted", { callId: callTag }, "debug");
        session?.onInterrupt(typeof message.utteranceUntilInterrupt === "string" ? message.utteranceUntilInterrupt : "");
        break;
      case "dtmf":
        // Which key is not logged: it is only looked at for the one key that asks to be forgotten.
        logEvent("dtmf_received", { callId: callTag }, "debug");
        session?.onDtmf(message.digit).catch(failCall);
        break;
      case "error":
        // The description can quote what this server sent, so only its error code is logged.
        // Twilio ends the session itself after most codes (https://www.twilio.com/docs/voice/conversationrelay/websocket-messages,
        // "Conversation Relay error codes", column "Ends session"): a log line is all that is left to do.
        logEvent(
          "error",
          { callId: callTag, where: "conversationrelay", code: /code: (\d+)/.exec(String(message.description))?.[1] ?? "unknown" },
          "error",
        );
        break;
      default:
        // The type comes from the network: only a plain word is written down.
        logEvent("message_ignored", { callId: callTag, reason: "unhandled type", messageType: /^\w{1,30}$/.test(String(message.type)) ? String(message.type) : "other" }, "warn");
    }
  }

  socket.on("close", finish);

  return {
    endForRestart() {
      if (rejected || failed || finished) return false;
      if (!session) {
        send({ type: "end" });
        return false;
      }
      session.endForRestart();
      return true;
    },
    end() {
      if (!endSent) send({ type: "end" });
    },
  };
}
