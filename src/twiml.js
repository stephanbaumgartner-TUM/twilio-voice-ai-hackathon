// @ts-check
import { config } from "./config.js";
import { FIRST_TIME_GREETING } from "./characters/supervisor.js";

/**
 * TwiML that hands the call to ConversationRelay, which then opens a WebSocket to /ws.
 *
 * @param {string} host Public hostname of this server, without scheme.
 */
export function relayTwiml(host) {
  const attributes = {
    url: `wss://${host}/ws`,
    welcomeGreeting: FIRST_TIME_GREETING,
    language: config.relay.language,
    ttsProvider: config.relay.ttsProvider,
    voice: config.relay.voice,
  };
  const rendered = Object.entries(attributes)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}="${escapeXml(value)}"`)
    .join(" ");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay ${rendered} /></Connect></Response>`;
}

/** @param {string} value */
function escapeXml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
