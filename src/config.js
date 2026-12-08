// @ts-check
import "dotenv/config";

/** @typedef {"low" | "medium" | "high" | "xhigh" | "max"} Effort */

/**
 * The model of the free default: the Flash-Lite model Google lists as stable and recommends for new
 * projects, with a free tier. It thinks at the lowest level by default, which is what a phone call
 * wants, so no request option is needed. https://ai.google.dev/gemini-api/docs/models
 */
export const DEFAULT_MODEL = "gemini-3.5-flash-lite";

/** Gemini's OpenAI-compatible endpoint, see https://ai.google.dev/gemini-api/docs/openai */
export const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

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

  const baseUrl = env.LLM_BASE_URL || DEFAULT_BASE_URL;
  const model = env.LLM_MODEL || (anthropic ? ANTHROPIC_DEFAULTS.model : DEFAULT_MODEL);
  // No provider-specific field by default: a field one model accepts is an HTTP 400 on another.
  const defaultOptions = anthropic ? ANTHROPIC_DEFAULTS.requestOptions : {};

  return {
    port: Number(env.PORT) || 8080,
    /**
     * Public hostname without scheme. Render sets RENDER_EXTERNAL_HOSTNAME.
     * Empty: use the Host header of the /twiml request.
     */
    publicHost: env.PUBLIC_HOST || env.RENDER_EXTERNAL_HOSTNAME || "",
    llm: {
      provider,
      baseUrl,
      apiKey: (anthropic ? env.ANTHROPIC_API_KEY : env.LLM_API_KEY) || "",
      model,
      /** Replies are a few sentences; the cap stops a runaway reply. A model's thinking counts against it. */
      maxTokens: parseMaxTokens(env.LLM_MAX_TOKENS, anthropic ? ANTHROPIC_DEFAULTS.maxTokens : 1024),
      /** Extra fields of every model request that only this provider understands. */
      requestOptions: parseRequestOptions(env.LLM_REQUEST_OPTIONS, defaultOptions),
      /** Second provider for when the first is rate-limited. Only for `openai-compatible`. */
      fallback: env.LLM_FALLBACK_BASE_URL
        ? {
            baseUrl: env.LLM_FALLBACK_BASE_URL,
            apiKey: env.LLM_FALLBACK_API_KEY || "",
            model: env.LLM_FALLBACK_MODEL || "",
          }
        : null,
    },
    /** <ConversationRelay> attributes. Empty values fall back to Twilio's defaults. */
    relay: {
      language: env.CR_LANGUAGE || "en-US",
      ttsProvider: env.CR_TTS_PROVIDER || "",
      voice: env.CR_VOICE || "",
    },
  };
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
 * @param {string | undefined} value
 * @param {Record<string, unknown>} fallback
 * @returns {Record<string, unknown>}
 */
function parseRequestOptions(value, fallback) {
  if (!value) return fallback;
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    // The parser's message can quote the value, so it is not passed on.
    throw new Error("LLM_REQUEST_OPTIONS must be a JSON object, for example {}");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("LLM_REQUEST_OPTIONS must be a JSON object, for example {}");
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

export const config = loadConfig(process.env);
