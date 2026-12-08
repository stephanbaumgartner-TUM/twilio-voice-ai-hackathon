// @ts-check
import "dotenv/config";

const env = process.env;

/** A positive number from the environment, else the default. @param {string | undefined} value @param {number} fallback */
const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
/** A number from the environment that may be zero, else the default. @param {string | undefined} value @param {number} fallback */
const nonNegative = (value, fallback) => (value?.trim() && Number(value) >= 0 ? Number(value) : fallback);

/** @typedef {"low" | "medium" | "high" | "xhigh" | "max"} Effort */

export const config = {
  port: Number(env.PORT) || 8080,
  /**
   * Public hostname without scheme. Render sets RENDER_EXTERNAL_HOSTNAME.
   * Empty: use the Host header of the /twiml request.
   */
  publicHost: env.PUBLIC_HOST || env.RENDER_EXTERNAL_HOSTNAME || "",
  /** Log level of the JSON logs: debug, info, warn, error or silent. */
  logLevel: env.LOG_LEVEL || "info",
  /** Keyed hash of caller numbers (see `callerKey` in log.js). Empty: a random secret per start. */
  callerHashSecret: env.CALLER_HASH_SECRET || "",
  /** The team's own numbers: exempt from the per-caller limit only. */
  teamTestNumbers: (env.TEAM_TEST_NUMBERS || "")
    .split(",")
    .map((number) => number.trim())
    .filter(Boolean),
  /** What a public number may cost: the Twilio promo credit is the whole budget. See src/limits.js. */
  limits: {
    maxCallSeconds: positive(env.MAX_CALL_SECONDS, 240),
    /** The character says a closing line this long before the call is cut off. */
    closingLeadSeconds: 15,
    maxConcurrentCalls: positive(env.MAX_CONCURRENT_CALLS, 2),
    maxCallsPerCallerPerDay: positive(env.MAX_CALLS_PER_CALLER_PER_DAY, 4),
    maxCallMinutesPerDay: positive(env.MAX_CALL_MINUTES_PER_DAY, 20),
    /** Minutes since the service started. 0 switches this limit off. */
    totalCallMinutesBudget: nonNegative(env.TOTAL_CALL_MINUTES_BUDGET, 200),
  },
  llm: {
    /**
     * `openai-compatible` (default when LLM_API_KEY is set: the free Gemini tier) or `anthropic`.
     * Rule zero: the deployed service never uses `anthropic`.
     */
    provider: env.LLM_PROVIDER || (env.LLM_API_KEY ? "openai-compatible" : "anthropic"),
    apiKey: env.LLM_API_KEY || "",
    baseUrl: env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai",
    /** Fields only an OpenAI-compatible provider understands. Less reasoning means an earlier first word. */
    extraBody: env.LLM_REASONING_EFFORT ? { reasoning_effort: env.LLM_REASONING_EFFORT } : {},
    model: env.LLM_MODEL || env.ANTHROPIC_MODEL || (env.LLM_API_KEY ? "gemini-3.5-flash-lite" : "claude-opus-5-5"),
    /** Replies are a few sentences; this bounds spend per reply on a public phone number. */
    maxTokens: 16000,
    /** Extra fields of every model request that only this provider understands. */
    requestOptions: {
      /** Lower effort means less thinking before the first spoken word. */
      output_config: { effort: /** @type {Effort} */ (env.ANTHROPIC_EFFORT || "low") },
      cache_control: { type: /** @type {const} */ ("ephemeral") },
    },
  },
  /** <ConversationRelay> attributes. Empty values fall back to Twilio's defaults. */
  relay: {
    language: env.CR_LANGUAGE || "en-US",
    ttsProvider: env.CR_TTS_PROVIDER || "",
    voice: env.CR_VOICE || "",
  },
};
