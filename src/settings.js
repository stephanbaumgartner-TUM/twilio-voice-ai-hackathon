// @ts-check
// Reads and validates the settings. This module has no side effects: it reads no file and not
// `process.env`, so tests can import it whatever a developer has in their `.env`. The values the
// service runs with are in `config.js`.
import { DEFAULT_CUSTOMER_THREE_VOICE, DEFAULT_CUSTOMER_TWO_VOICE, DEFAULT_CUSTOMER_VOICE, DEFAULT_SUPERVISOR_VOICE, DEFAULT_VOICE_BANDS, bandVoice, parseAudition, parseBandSettings, parseBandThresholds, parseVoice, parseVoiceBandsSwitch } from "./voices.js";

/** @typedef {"low" | "medium" | "high" | "xhigh" | "max"} Effort */

/**
 * The model of the free default: the Flash-Lite model Google lists as stable and recommends for new
 * projects, with a free tier. It thinks at the lowest level by default, which is what a phone call
 * wants, so no request option is needed. https://ai.google.dev/gemini-api/docs/models
 */
export const DEFAULT_MODEL = "gemini-3.5-flash-lite";

/** Request fields for the default provider and model when LLM_REQUEST_OPTIONS is not set. */
export const GEMINI_DEFAULT_OPTIONS = Object.freeze({ reasoning_effort: "minimal" });

/**
 * Request fields that `Conversation` and the model adapter set themselves. `n` is here because the
 * adapter reads one choice only. The one list is used by `Conversation` and by `loadConfig`.
 */
export const RESERVED_REQUEST_FIELDS = ["model", "max_tokens", "system", "messages", "tools", "stream", "n"];

/** Gemini's OpenAI-compatible endpoint, see https://ai.google.dev/gemini-api/docs/openai */
export const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

/** Model requests one call may make, aborted ones included (`MAX_MODEL_REQUESTS_PER_CALL`). */
export const DEFAULT_MAX_MODEL_REQUESTS_PER_CALL = 40;

/** The same defaults the Anthropic-only version had. */
const ANTHROPIC_DEFAULTS = {
  model: "claude-opus-5-5",
  maxTokens: 16000,
  requestOptions: {
    /** Lower effort means less thinking before the first spoken word. */
    output_config: { effort: /** @type {Effort} */ ("low") },
    cache_control: { type: /** @type {const} */ ("ephemeral") },
  },
};

/**
 * Every character must sound different: two characters with the same voice ID would be told apart only by words.
 * @template {Record<string, string>} T
 * @param {T} voices
 * @returns {T}
 */
function distinctVoices(voices) {
  const ids = Object.values(voices).map((voice) => voice.split("-")[0]);
  if (new Set(ids).size !== ids.length) {
    throw new Error("CR_VOICE_CUSTOMER, CR_VOICE_SUPERVISOR, CR_VOICE_CUSTOMER_TWO and CR_VOICE_CUSTOMER_THREE must use four different voice IDs");
  }
  return voices;
}

/**
 * Every customer voice must still be valid with the settings of each band (same voice ID and model, other settings).
 * @template {{ customer: string, customerTwo: string, customerThree: string }} T
 * @param {T} voices
 * @param {import("./voices.js").VoiceBands} bands
 * @returns {T}
 */
function checkBandVariants(voices, bands) {
  for (const voice of [voices.customer, voices.customerTwo, voices.customerThree]) {
    bandVoice(voice, bands.heated);
    bandVoice(voice, bands.calm);
  }
  return voices;
}

/**
 * Reads the settings from the environment. Throws an `Error` with a clear, key-free
 * message for values that cannot work.
 *
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env) {
  const provider = env.LLM_PROVIDER || "openai-compatible";
  if (provider !== "openai-compatible" && provider !== "anthropic") {
    throw new Error(`LLM_PROVIDER must be "openai-compatible" or "anthropic"`);
  }
  const anthropic = provider === "anthropic";
  const voiceBands = {
    enabled: parseVoiceBandsSwitch(env.CR_VOICE_BANDS),
    ...parseBandThresholds(env.CR_VOICE_HEATED_FROM_MOOD, env.CR_VOICE_CALM_UNTIL_MOOD),
    heated: parseBandSettings("CR_VOICE_HEATED", env.CR_VOICE_HEATED, DEFAULT_VOICE_BANDS.heated),
    calm: parseBandSettings("CR_VOICE_CALM", env.CR_VOICE_CALM, DEFAULT_VOICE_BANDS.calm),
  };

  // These two were replaced by LLM_MODEL and LLM_REQUEST_OPTIONS. Ignoring them silently would
  // leave an existing setup on the most expensive default model.
  for (const name of ["ANTHROPIC_MODEL", "ANTHROPIC_EFFORT"]) {
    if (env[name]) {
      throw new Error(
        `${name} is no longer read. Use LLM_MODEL for the model and LLM_REQUEST_OPTIONS for request fields such as {"output_config":{"effort":"low"}}`,
      );
    }
  }

  const baseUrl = env.LLM_BASE_URL ? checkUrl("LLM_BASE_URL", env.LLM_BASE_URL) : DEFAULT_BASE_URL;
  const model = env.LLM_MODEL || (anthropic ? ANTHROPIC_DEFAULTS.model : DEFAULT_MODEL);
  // A provider-specific field only for the default provider and model: a field one model accepts is an HTTP 400 on
  // another. Gemini 3 cannot switch thinking off; at its lowest level the first word comes about twice as fast.
  const geminiDefault = !anthropic && baseUrl === DEFAULT_BASE_URL && model === DEFAULT_MODEL;
  const defaultOptions = anthropic ? ANTHROPIC_DEFAULTS.requestOptions : geminiDefault ? { ...GEMINI_DEFAULT_OPTIONS } : {};

  /** @type {{ baseUrl: string, apiKey: string, model: string, requestOptions: Record<string, unknown> } | null} */
  let fallback = null;
  if (env.LLM_FALLBACK_BASE_URL) {
    if (anthropic) {
      throw new Error("LLM_FALLBACK_BASE_URL is set, but a fallback provider only exists for LLM_PROVIDER=openai-compatible");
    }
    fallback = {
      baseUrl: checkUrl("LLM_FALLBACK_BASE_URL", env.LLM_FALLBACK_BASE_URL),
      apiKey: env.LLM_FALLBACK_API_KEY || "",
      model: env.LLM_FALLBACK_MODEL || "",
      // Only these go to the fallback, never the primary's: a field meant for one provider can be an HTTP 400 on the other.
      requestOptions: parseRequestOptions("LLM_FALLBACK_REQUEST_OPTIONS", env.LLM_FALLBACK_REQUEST_OPTIONS, {}),
    };
  } else {
    for (const name of ["LLM_FALLBACK_API_KEY", "LLM_FALLBACK_MODEL", "LLM_FALLBACK_REQUEST_OPTIONS"]) {
      if (env[name]) throw new Error(`${name} is set, but LLM_FALLBACK_BASE_URL is not, so there is no fallback provider`);
    }
  }

  return {
    port: Number(env.PORT) || 8080,
    /**
     * Public hostname without scheme. Render sets RENDER_EXTERNAL_HOSTNAME.
     * Empty: use the Host header of the /twiml request.
     */
    publicHost: env.PUBLIC_HOST || env.RENDER_EXTERNAL_HOSTNAME || "",
    twilio: {
      /** Only used to check `X-Twilio-Signature`. Parsed and validated in src/security/twilio-signature.js. */
      authToken: env.TWILIO_AUTH_TOKEN || "",
      signatureMode: env.TWILIO_SIGNATURE_MODE || "",
      signatureWsMode: env.TWILIO_SIGNATURE_WS_MODE || "",
    },
    /**
     * The browser call `/call` (src/browser-call/). On only when all four are set: the page hands out short-lived
     * Access Tokens signed with the API key, whose grant allows calls to the TwiML App only.
     */
    browserCall: {
      accountSid: (env.TWILIO_ACCOUNT_SID || "").trim(),
      apiKey: (env.TWILIO_API_KEY || "").trim(),
      apiSecret: (env.TWILIO_API_SECRET || "").trim(),
      appSid: (env.TWILIO_TWIML_APP_SID || "").trim(),
    },
    /** Seconds between requests the service sends to its own `/health` to stay awake on a free host. 0: off. */
    keepAwakeSeconds: parseKeepAwake(env.KEEP_AWAKE_SECONDS),
    /** Log level of the JSON logs: debug, info, warn, error or silent. */
    logLevel: env.LOG_LEVEL || "info",
    /** Keyed hash of caller numbers (see `callerKey` in log.js). Empty: a random secret per start. */
    callerHashSecret: env.CALLER_HASH_SECRET || "",
    /** The team's own numbers: exempt from the per-caller limit only. */
    teamTestNumbers: (env.TEAM_TEST_NUMBERS || "")
      .split(",")
      .map((number) => number.trim())
      .filter(Boolean),
    /** Secret of the team view `/live?team=<token>` (needs `TEAM_TEST_NUMBERS`). Empty: off. Checked in src/app.js. */
    teamViewToken: env.TEAM_VIEW_TOKEN || "",
    /**
     * Memory across calls (src/memory/). `databaseUrl` and `authToken`: a free Turso (libSQL) database.
     * `dataDir`: folder of a local database file. Neither: memory is kept in the process and lost on restart.
     */
    memory: parseMemory(env),
    /** What a public number may cost: the Twilio promo credit is the whole budget. See src/limits.js. */
    limits: {
      maxCallSeconds: positive(env.MAX_CALL_SECONDS, 240),
      /** Model requests one call may make, aborted ones included. At the limit the call says a fixed line and ends. */
      maxModelRequestsPerCall: positive(env.MAX_MODEL_REQUESTS_PER_CALL, DEFAULT_MAX_MODEL_REQUESTS_PER_CALL),
      /** The character says a closing line this long before the call is cut off. */
      closingLeadSeconds: 15,
      maxConcurrentCalls: positive(env.MAX_CONCURRENT_CALLS, 2),
      maxCallsPerCallerPerDay: positive(env.MAX_CALLS_PER_CALLER_PER_DAY, 4),
      maxCallMinutesPerDay: positive(env.MAX_CALL_MINUTES_PER_DAY, 20),
      /** Minutes since the service started. 0 switches this limit off. */
      totalCallMinutesBudget: nonNegative(env.TOTAL_CALL_MINUTES_BUDGET, 200),
    },
    llm: {
      provider,
      baseUrl,
      apiKey: (anthropic ? env.ANTHROPIC_API_KEY : env.LLM_API_KEY) || "",
      model,
      /** Replies are a few sentences; the cap stops a runaway reply. A model's thinking counts against it. */
      maxTokens: parseMaxTokens(env.LLM_MAX_TOKENS, anthropic ? ANTHROPIC_DEFAULTS.maxTokens : 1024),
      /** Extra fields of every model request that only this provider understands. */
      requestOptions: parseRequestOptions("LLM_REQUEST_OPTIONS", env.LLM_REQUEST_OPTIONS, defaultOptions),
      /** Second provider for when the first is rate-limited. Only for `openai-compatible`. */
      fallback,
    },
    /**
     * Own scenarios (src/scenarios/). `dir`: folder of scenario files, read once at startup. `force`: a scenario
     * name (file name without .json, or a built-in id) that every call plays. Checked in `loadScenarioCatalog`.
     */
    scenarios: {
      dir: (env.SCENARIO_DIR || "").trim(),
      force: (env.SCENARIO_FORCE || "").trim(),
    },
    /** <ConversationRelay> attributes. Empty values fall back to Twilio's defaults. */
    relay: {
      language: env.CR_LANGUAGE || "en-US",
      ttsProvider: env.CR_TTS_PROVIDER || "",
      voice: env.CR_VOICE || "",
      /** ElevenLabs voice of each character, checked against the documented format (src/voices.js). `customer` is Dana. */
      voices: checkBandVariants(distinctVoices({
        customer: parseVoice("CR_VOICE_CUSTOMER", env.CR_VOICE_CUSTOMER, DEFAULT_CUSTOMER_VOICE),
        supervisor: parseVoice("CR_VOICE_SUPERVISOR", env.CR_VOICE_SUPERVISOR, DEFAULT_SUPERVISOR_VOICE),
        customerTwo: parseVoice("CR_VOICE_CUSTOMER_TWO", env.CR_VOICE_CUSTOMER_TWO, DEFAULT_CUSTOMER_TWO_VOICE),
        customerThree: parseVoice("CR_VOICE_CUSTOMER_THREE", env.CR_VOICE_CUSTOMER_THREE, DEFAULT_CUSTOMER_THREE_VOICE),
      }), voiceBands),
      /** The customer's voice follows the server's mood: thresholds and the settings of the heated and calm band (src/voices.js). */
      voiceBands,
    },
    /**
     * The rewind after the debrief (src/call/rewind.js): `enabled` (`REWIND`, default on), how long the offer waits for an answer
     * once it has been spoken (`REWIND_OFFER_MS`) and how much time the call must have left for the replay (`REWIND_REPLAY_MS`).
     */
    rewind: {
      enabled: parseRewindSwitch(env.REWIND),
      offerMs: parseMilliseconds("REWIND_OFFER_MS", env.REWIND_OFFER_MS, 7000, 1000, 30_000),
      replayMs: parseMilliseconds("REWIND_REPLAY_MS", env.REWIND_REPLAY_MS, 40_000, 10_000, 120_000),
    },
    /** Every call only speaks the same sentence with each candidate voice, then ends. No model call. */
    voiceAudition: parseAudition(env.VOICE_AUDITION),
  };
}

/** A positive number from the environment, else the default. @param {string | undefined} value @param {number} fallback */
const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
/** A number from the environment that may be zero, else the default. @param {string | undefined} value @param {number} fallback */
const nonNegative = (value, fallback) => (value?.trim() && Number(value) >= 0 ? Number(value) : fallback);

/**
 * `REWIND`: `on` or `off`, default `on`. The value is not echoed.
 *
 * @param {string | undefined} value
 */
function parseRewindSwitch(value) {
  const text = value?.trim();
  if (!text || text === "on") return true;
  if (text === "off") return false;
  throw new Error("REWIND must be on or off");
}

/**
 * A whole number of milliseconds between `min` and `max`, default `fallback` when unset or empty. The value is not echoed.
 *
 * @param {string} name
 * @param {string | undefined} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function parseMilliseconds(name, value, fallback, min, max) {
  if (!value?.trim()) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be a whole number of milliseconds from ${min} to ${max}`);
  }
  return number;
}

/**
 * `KEEP_AWAKE_SECONDS`: 0 (off, also when empty) or 60 to 600 whole seconds. The value is not echoed.
 *
 * @param {string | undefined} value
 */
function parseKeepAwake(value) {
  if (!value?.trim()) return 0;
  const number = Number(value);
  if (!Number.isInteger(number) || (number !== 0 && (number < 60 || number > 600))) {
    throw new Error("KEEP_AWAKE_SECONDS must be 0 (off) or a whole number of seconds from 60 to 600");
  }
  return number;
}

/**
 * @param {string} name
 * @param {string} value
 */
function checkUrl(name, value) {
  /** @type {URL | null} */
  let url = null;
  try {
    url = new URL(value);
  } catch {
    // The parser's message can quote the value, so it is not passed on.
  }
  if (url?.protocol !== "http:" && url?.protocol !== "https:") {
    throw new Error(`${name} must be an http:// or https:// URL, for example https://api.example.com/v1`);
  }
  // The request path is appended to this URL, and the key travels in a header.
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not contain a user name, a password, a query string or a fragment`);
  }
  return value;
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ databaseUrl: string, authToken: string, dataDir: string }}
 */
function parseMemory(env) {
  const databaseUrl = env.TURSO_DATABASE_URL?.trim() || "";
  const authToken = env.TURSO_AUTH_TOKEN?.trim() || "";
  if (authToken && !databaseUrl) throw new Error("TURSO_AUTH_TOKEN is set, but TURSO_DATABASE_URL is not");
  if (databaseUrl) {
    /** @type {URL | null} */
    let url = null;
    try {
      url = new URL(databaseUrl);
    } catch {
      // The parser's message can quote the value, so it is not passed on.
    }
    if (url?.protocol !== "libsql:" && url?.protocol !== "https:") {
      throw new Error("TURSO_DATABASE_URL must be a libsql:// or https:// URL, for example libsql://example.turso.io");
    }
    // The token has its own variable; a URL with credentials would end up in logs and process listings.
    if (url.username || url.password || url.search || url.hash) {
      throw new Error("TURSO_DATABASE_URL must not contain a user name, a password, a query string or a fragment");
    }
    if (!authToken) throw new Error("TURSO_DATABASE_URL is set, but TURSO_AUTH_TOKEN is not");
  }
  return { databaseUrl, authToken, dataDir: env.DATA_DIR?.trim() || "" };
}

/**
 * @param {string | undefined} value
 * @param {number} fallback
 */
function parseMaxTokens(value, fallback) {
  if (!value) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new Error("LLM_MAX_TOKENS must be a positive whole number");
  return number;
}

/**
 * @param {string} name
 * @param {string | undefined} value
 * @param {Record<string, unknown>} fallback
 * @returns {Record<string, unknown>}
 */
function parseRequestOptions(name, value, fallback) {
  if (!value) return fallback;
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    // The parser's message can quote the value, so it is not passed on.
    throw new Error(`${name} must be a JSON object, for example {}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON object, for example {}`);
  }
  const options = /** @type {Record<string, unknown>} */ (parsed);
  const reserved = RESERVED_REQUEST_FIELDS.filter((field) => field in options);
  if (reserved.length > 0) {
    throw new Error(`${name} must not set ${reserved.join(", ")}: the service sets ${reserved.length === 1 ? "it" : "them"} itself`);
  }
  return options;
}
