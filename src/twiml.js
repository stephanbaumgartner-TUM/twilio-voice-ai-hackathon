// @ts-check
import { config } from "./config.js";
import { DEFAULT_CUSTOMER_THREE_VOICE, DEFAULT_CUSTOMER_TWO_VOICE, DEFAULT_VOICE_BANDS, auditionLanguages, bandCode, bandVoice } from "./voices.js";
import * as dana from "./characters/customer-dana.js";
import * as june from "./characters/customer-june.js";
import * as walter from "./characters/customer-walter.js";
import * as supervisor from "./characters/supervisor.js";

/**
 * TwiML that hands the call to ConversationRelay, which then opens a WebSocket to /ws.
 *
 * One voice per character: the supervisor has a `<Language>` element, every customer has three with `CR_VOICE_BANDS=on` (one per mood band, see
 * `customerEntries`) and one with it off, and every reply names its
 * character's language code in `lang`. The codes must differ because Twilio picks the voice by code. All three
 * customers are declared, not only the one the plan chose: the case is settled at `setup` (`SCENARIO_FORCE` may name
 * another customer than the plan), and a declared language that is never used costs nothing.
 * - `language` and `transcriptionLanguage` are the caller's language, so speech recognition
 *   stays on one code for the whole call.
 * - `ttsLanguage` is the supervisor's code, so the welcome greeting (which carries no `lang`)
 *   is meant to be spoken in her voice. The documentation does not say which language setting the
 *   welcome greeting uses; if it turns out to use `language`, the greeting plays in the default voice.
 * - A `<Hangup/>` after `<Connect>` ends the call once the server has sent `end`.
 *
 * - `dtmfDetection` is on, so that a key press (the star key asks the supervisor to forget the caller) arrives as a `dtmf` message.
 *
 * Audition mode (`VOICE_AUDITION=1`): no welcome greeting, no key detection (nobody is remembered in an audition),
 * and one `<Language>` per candidate voice (see src/voices.js) instead of the two characters'.
 *
 * @param {string} host Public hostname of this server, without scheme.
 * @param {{ greeting?: string, audition?: boolean, voices?: { customer: string, supervisor: string, customerTwo?: string, customerThree?: string }, voiceBands?: import("./voices.js").VoiceBands }} [options]
 *   `greeting`: what the supervisor says first (the call plan's greeting). Default: the first-time greeting.
 *   `audition`, `voices`: default from the configuration.
 */
export function relayTwiml(
  host,
  { greeting = supervisor.FIRST_TIME_GREETING, audition = config.voiceAudition, voices = config.relay.voices, voiceBands = config.relay.voiceBands ?? DEFAULT_VOICE_BANDS } = {},
) {
  const attributes = {
    url: `wss://${host}/ws`,
    welcomeGreeting: audition ? "" : greeting,
    ...(audition ? {} : { dtmfDetection: "true" }),
    language: config.relay.language,
    transcriptionLanguage: config.relay.language,
    ttsLanguage: supervisor.VOICE.language,
    ttsProvider: config.relay.ttsProvider,
    voice: config.relay.voice,
    // In the audition nobody should cut a voice short by saying something; the lines are queued at once.
    ...(audition ? { interruptible: "none" } : {}),
  };
  const entries = audition
    ? auditionLanguages(voices.customer, voiceBands)
    : [
        { code: supervisor.VOICE.language, voice: voices.supervisor },
        ...customerEntries(dana.VOICE.language, voices.customer, voiceBands),
        ...customerEntries(walter.VOICE.language, voices.customerTwo ?? DEFAULT_CUSTOMER_TWO_VOICE, voiceBands),
        ...customerEntries(june.VOICE.language, voices.customerThree ?? DEFAULT_CUSTOMER_THREE_VOICE, voiceBands),
      ];
  const languages = entries.map(({ code, voice }) => `<Language ${render({ code, ttsProvider: "ElevenLabs", voice })} />`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay ${render(attributes)}>${languages}</ConversationRelay></Connect><Hangup/></Response>`;
}

/**
 * The `<Language>` elements of one customer: the neutral band (the configured voice, the character's own code) and
 * the heated and calm band (same voice ID and model, other settings, a code of their own). The session picks the
 * code of the band the server's mood falls in (src/call/session.js). With `CR_VOICE_BANDS=off` (the default) only the
 * neutral element is declared.
 *
 * @param {string} code
 * @param {string} voice
 * @param {import("./voices.js").VoiceBands} bands
 */
function customerEntries(code, voice, bands) {
  if (!bands.enabled) return [{ code, voice }];
  return [
    { code, voice },
    { code: bandCode(code, "heated"), voice: bandVoice(voice, bands.heated) },
    { code: bandCode(code, "calm"), voice: bandVoice(voice, bands.calm) },
  ];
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
