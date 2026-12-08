// @ts-check
import { Conversation } from "./agent.js";

/**
 * Speaks the ConversationRelay WebSocket protocol for one call: Twilio sends
 * the caller's speech as text, we answer with text tokens for Twilio to speak.
 * Message reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 *
 * @param {import("ws").WebSocket} socket
 * @param {ConstructorParameters<typeof Conversation>[0]["client"]} client
 */
export function handleRelaySocket(socket, client) {
  /** @type {Conversation | null} */
  let conversation = null;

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

    switch (message.type) {
      case "setup":
        console.log(`Call ${message.callSid} connected (${message.direction ?? "unknown direction"})`);
        conversation = new Conversation({
          client,
          call: { callSid: message.callSid, from: message.from, to: message.to },
          say: (token, last) => send({ type: "text", token, last }),
        });
        break;
      case "prompt":
        // With partialPrompts enabled Twilio also sends unfinished transcripts; wait for the final one.
        if (message.last === false) break;
        console.log("Caller:", message.voicePrompt);
        conversation?.respond(message.voicePrompt);
        break;
      case "interrupt":
        console.log("Caller interrupted after:", message.utteranceUntilInterrupt);
        conversation?.interrupt(message.utteranceUntilInterrupt ?? "");
        break;
      case "dtmf":
        console.log("Caller pressed:", message.digit);
        break;
      case "error":
        console.error("ConversationRelay error:", message.description);
        break;
      default:
        console.log("Unhandled ConversationRelay message:", message.type);
    }
  });

  socket.on("close", () => {
    console.log("Call disconnected");
    conversation?.close();
  });
}
