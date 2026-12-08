// @ts-check
import Anthropic from "@anthropic-ai/sdk";
import { createOpenAiCompatibleClient } from "./openai-compatible.js";

/** How long the model may take to answer before the call hears the fixed "error" sentence instead. */
export const MODEL_TIMEOUT_MS = 8000;
/** At most one quick retry of a failed model request. */
export const MODEL_MAX_RETRIES = 1;

/**
 * The model client for the configured provider. Every model call of the service goes through it.
 * Throws an `Error` whose message names the missing setting and never contains a key.
 *
 * @param {Pick<ReturnType<typeof import("../settings.js").loadConfig>["llm"],
 *   "provider" | "baseUrl" | "apiKey" | "model" | "fallback">} llmConfig
 * @returns {import("./types.js").ModelClient}
 */
export function createLlmClient(llmConfig) {
  switch (llmConfig.provider) {
    case "anthropic":
      if (!llmConfig.apiKey) throw new Error("ANTHROPIC_API_KEY is not set (needed for LLM_PROVIDER=anthropic)");
      // The SDK's defaults (two retries, ten minutes) would keep a caller waiting in silence.
      return new Anthropic({ apiKey: llmConfig.apiKey, timeout: MODEL_TIMEOUT_MS, maxRetries: MODEL_MAX_RETRIES });
    case "openai-compatible": {
      if (!llmConfig.apiKey) throw new Error("LLM_API_KEY is not set");
      const { fallback } = llmConfig;
      if (fallback && !fallback.apiKey) throw new Error("LLM_FALLBACK_API_KEY is not set");
      if (fallback && !fallback.model) throw new Error("LLM_FALLBACK_MODEL is not set");
      return createOpenAiCompatibleClient({
        baseUrl: llmConfig.baseUrl,
        apiKey: llmConfig.apiKey,
        ...(fallback ? { fallback } : {}),
      });
    }
    default:
      throw new Error(`Unknown LLM_PROVIDER "${String(llmConfig.provider).slice(0, 40)}"`);
  }
}
