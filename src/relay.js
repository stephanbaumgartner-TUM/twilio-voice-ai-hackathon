// @ts-check
import { CallSession } from "./call/session.js";
import { callerKey, logEvent, shortSid } from "./log.js";

/**
 * Speaks the ConversationRelay WebSocket protocol for one call: Twilio sends
 * the caller's speech as text, we answer with text tokens for Twilio to speak.
 * What is said, and by whom, is decided by the call session (src/call/session.js).
 * Message reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 *
 * @param {import("ws").WebSocket} socket
 * @param {ConstructorParameters<typeof CallSession>[0]["client"]} client
 * @param {Partial<Pick<ConstructorParameters<typeof CallSession>[0], "now" | "closingDelayMs" | "maxElapsedMs" | "maxCallMs" | "closingLeadMs" | "timers" | "silenceMs">>} [sessionOptions]
 * @param {{ admit?: (callSid: unknown) => boolean, onClose?: (callSid: unknown, summary?: { outcome: string, turns: number }) => void }} [hooks]
 *   The limits (src/limits.js) decide in `admit` whether a call may connect (without the hook every `setup` is
 *   accepted) and learn in `onClose` that it ended. A rejected `setup` never reaches `onClose`.
 */
export function handleRelaySocket(socket, client, sessionOptions = {}, hooks = {}) {
  /** @type {CallSession | null} */
  let session = null;
  let callTag = "unknown";
  /** @type {unknown} */
  let callSid;
  /** Set once a `setup` was rejected: the socket is closing and nothing else on it is looked at. */
  let rejected = false;
  /** Set once a `setup` was accepted. Only such a socket reports its end, even if no session came of it. */
  let admitted = false;

  /** @param {Record<string, unknown>} message */
  const send = (message) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };

  socket.on("message", (data) => {
    if (rejected) return;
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
          logEvent("call_rejected", { callId: shortSid(message.callSid), reason: "not admitted" }, "warn");
          socket.close(1008, "Call not admitted");
          setTimeout(() => socket.terminate(), 2_000).unref();
          break;
        }
        admitted = true;
        callSid = message.callSid;
        callTag = shortSid(message.callSid);
        logEvent("call_started", { callId: callTag, caller: callerKey(message.from) });
        session = new CallSession({
          ...sessionOptions,
          client,
          send,
          hangUp: () => {
            socket.close(1000, "Maximum call duration");
            // Do not wait for a close handshake that may never come.
            setTimeout(() => socket.terminate(), 2_000).unref();
          },
          call: { callSid: message.callSid, from: message.from, to: message.to },
        });
        session.start();
        break;
      case "prompt":
        // With partialPrompts enabled Twilio also sends unfinished transcripts; wait for the final one.
        if (message.last === false) break;
        logEvent("prompt_received", { callId: callTag }, "debug");
        session?.onPrompt(message.voicePrompt);
        break;
      case "interrupt":
        logEvent("caller_interrupted", { callId: callTag }, "debug");
        session?.onInterrupt(message.utteranceUntilInterrupt ?? "");
        break;
      case "dtmf":
        logEvent("dtmf_received", { callId: callTag }, "debug");
        break;
      case "error":
        // The description can quote what this server sent, so only its error code is logged.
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
  });

  socket.on("close", () => {
    session?.close();
    if (!admitted) return;
    // The call's `call_ended` line is written by the limits (src/limits.js), which know the minutes.
    hooks.onClose?.(callSid, session?.summary());
  });
}
