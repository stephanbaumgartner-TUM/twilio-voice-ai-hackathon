// @ts-check
import { config } from "./config.js";
import * as customer from "./characters/customer-dana.js";
import * as supervisor from "./characters/supervisor.js";

/**
 * TwiML that hands the call to ConversationRelay, which then opens a WebSocket to /ws.
 *
 * Two voices: each character has a `<Language>` element, and every reply names its character's
 * language code in `lang`. The codes must differ because Twilio picks the voice by code.
 * - `language` and `transcriptionLanguage` are the caller's language, so speech recognition
 *   stays on one code for the whole call.
 * - `ttsLanguage` is the supervisor's code, so the welcome greeting (which carries no `lang`)
 *   is meant to be spoken in her voice. The documentation does not say which language setting the
 *   welcome greeting uses; if it turns out to use `language`, the greeting plays in the default voice.
 * - A `<Hangup/>` after `<Connect>` ends the call once the server has sent `end`.
 *
 * - `dtmfDetection` is on, so that a key press (the star key asks the supervisor to forget the caller) arrives as a `dtmf` message.
 *
 * @param {string} host Public hostname of this server, without scheme.
 * @param {string} [greeting] What the supervisor says first. Default: the first-time greeting.
 */
export function relayTwiml(host, greeting = supervisor.FIRST_TIME_GREETING) {
  const attributes = {
    url: `wss://${host}/ws`,
    welcomeGreeting: greeting,
    dtmfDetection: "true",
    language: config.relay.language,
    transcriptionLanguage: config.relay.language,
    ttsLanguage: supervisor.VOICE.language,
    ttsProvider: config.relay.ttsProvider,
    voice: config.relay.voice,
  };
  const languages = [supervisor.VOICE, customer.VOICE]
    .map(({ language, ttsProvider, voice }) => `<Language ${render({ code: language, ttsProvider, voice })} />`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay ${render(attributes)}>${languages}</ConversationRelay></Connect><Hangup/></Response>`;
}

/**
 * Answers a call that is over a limit with one spoken sentence, then hangs up. The call is answered, so it is billed.
 * No `voice` attribute: the default voice, so nothing depends on a voice setting.
 *
 * @param {string} sentence
 */
export function sayAndHangupTwiml(sentence) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(sentence)}</Say><Hangup/></Response>`;
}

/**
 * Refuses a call without answering it. Twilio docs (twilio.com/docs/voice/twiml/reject): `<Reject>` rejects the
 * call "without being billed", provided it is the first verb of the response.
 */
export function rejectTwiml() {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>`;
}

/** Renders XML attributes. Empty values are left out so that Twilio's defaults apply. @param {Record<string, string>} attributes */
function render(attributes) {
  return Object.entries(attributes)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}="${escapeXml(value)}"`)
    .join(" ");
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
