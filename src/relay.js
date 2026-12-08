// @ts-check
import { CallSession } from "./call/session.js";
import { shortSid } from "./log.js";

/**
 * Speaks the ConversationRelay WebSocket protocol for one call: Twilio sends
 * the caller's speech as text, we answer with text tokens for Twilio to speak.
 * What is said, and by whom, is decided by the call session (src/call/session.js).
 * Message reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 *
 * @param {import("ws").WebSocket} socket
 * @param {ConstructorParameters<typeof CallSession>[0]["client"]} client
 * @param {Partial<Pick<ConstructorParameters<typeof CallSession>[0], "now" | "closingDelayMs" | "maxElapsedMs" | "maxCallMs" | "closingLeadMs" | "timers">>} [sessionOptions]
 * @param {{ onSetup?: (callSid: unknown) => void, onClose?: (callSid: unknown) => void }} [hooks]
 *   The limits (src/limits.js) learn here that a call connected and that it ended.
 */
export function handleRelaySocket(socket, client, sessionOptions = {}, hooks = {}) {
  /** @type {CallSession | null} */
  let session = null;
  let callTag = "unknown";
  /** @type {unknown} */
  let callSid;

  /** @param {Record<string, unknown>} message */
  const send = (message) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };

  socket.on("message", (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      console.warn("Ignoring a WebSocket message that is not JSON");
      return;
    }
    if (message === null || typeof message !== "object") {
      console.warn("Ignoring a WebSocket message that is not a JSON object");
      return;
    }

    switch (message.type) {
      case "setup":
        // Twilio sends one setup per call. A second one on the same socket first ends the earlier call's count.
        if (callSid !== undefined && callSid !== message.callSid) hooks.onClose?.(callSid);
        callSid = message.callSid;
        callTag = shortSid(message.callSid);
        hooks.onSetup?.(callSid);
        console.log(`Call ...${callTag} started`);
        session?.close();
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
        console.log("Prompt received");
        session?.onPrompt(message.voicePrompt);
        break;
      case "interrupt":
        console.log("Caller interrupted");
        session?.onInterrupt(message.utteranceUntilInterrupt ?? "");
        break;
      case "dtmf":
        console.log("DTMF received");
        break;
      case "error":
        // The description can quote what this server sent, so only its error code is logged.
        console.error("ConversationRelay error, code", /code: (\d+)/.exec(String(message.description))?.[1] ?? "unknown");
        break;
      default:
        console.log("Unhandled ConversationRelay message type:", String(message.type));
    }
  });

  socket.on("close", () => {
    console.log(`Call ...${callTag} ended`);
    session?.close();
    hooks.onClose?.(callSid);
  });
}
