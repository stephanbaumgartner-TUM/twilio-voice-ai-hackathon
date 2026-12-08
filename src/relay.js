// @ts-check
import { Conversation } from "./agent.js";
import { defaultCharacter } from "./default-character.js";
import { shortSid } from "./log.js";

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
  let callTag = "unknown";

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
        callTag = shortSid(message.callSid);
        console.log(`Call ...${callTag} started`);
        conversation = new Conversation({
          ...defaultCharacter(),
          client,
          call: { callSid: message.callSid, from: message.from, to: message.to },
          say: (token, last) => send({ type: "text", token, last }),
        });
        break;
      case "prompt":
        // With partialPrompts enabled Twilio also sends unfinished transcripts; wait for the final one.
        if (message.last === false) break;
        console.log("Prompt received");
        conversation?.respond(message.voicePrompt);
        break;
      case "interrupt":
        console.log("Caller interrupted");
        conversation?.interrupt(message.utteranceUntilInterrupt ?? "");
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
    conversation?.close();
  });
}
