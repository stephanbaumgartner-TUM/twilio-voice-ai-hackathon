// @ts-check
import { createAnthropicClient } from "./anthropic.js";
import { createOpenAiCompatibleClient } from "./openai-compatible.js";

/**
 * How long a model provider may send nothing, from the request to the first part of the reply and between
 * two parts, before the call hears the character's fixed "error" sentence instead.
 */
export const MODEL_TIMEOUT_MS = 8000;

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
      return createAnthropicClient({ apiKey: llmConfig.apiKey, timeoutMs: MODEL_TIMEOUT_MS });
    case "openai-compatible": {
      if (!llmConfig.apiKey) throw new Error("LLM_API_KEY is not set");
      const { fallback } = llmConfig;
      if (fallback && !fallback.apiKey) throw new Error("LLM_FALLBACK_API_KEY is not set");
      if (fallback && !fallback.model) throw new Error("LLM_FALLBACK_MODEL is not set");
      return createOpenAiCompatibleClient({
        baseUrl: llmConfig.baseUrl,
        apiKey: llmConfig.apiKey,
        timeoutMs: MODEL_TIMEOUT_MS,
        ...(fallback ? { fallback } : {}),
      });
    }
    default:
      throw new Error(`Unknown LLM_PROVIDER "${String(llmConfig.provider).slice(0, 40)}"`);
  }
}
