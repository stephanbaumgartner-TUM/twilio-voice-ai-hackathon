// @ts-check
import "dotenv/config";

const env = process.env;

/** @typedef {"low" | "medium" | "high" | "xhigh" | "max"} Effort */

export const config = {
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
  },
  llm: {
    model: env.ANTHROPIC_MODEL || "claude-opus-5-5",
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
