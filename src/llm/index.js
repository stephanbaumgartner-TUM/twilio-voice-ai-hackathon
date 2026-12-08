// @ts-check
import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { createOpenAiCompatibleClient } from "./openai-compatible.js";

// The one place that decides which model provider the characters talk to. Everything that calls a model gets its
// client from here, so the provider is configuration (LLM_PROVIDER), not code.
//
//   openai-compatible  Any chat completions API; by default the free tier of the Gemini API with LLM_API_KEY.
//   anthropic          The Anthropic API. Paid: rule zero in CLAUDE.md forbids it on the deployed service.

/**
 * @param {Partial<import("./openai-compatible.js").ClientOptions>} [overrides] For example spacing and retries in the
 *   scenario evaluation.
 */
export function createLlmClient(overrides = {}) {
  if (config.llm.provider === "anthropic") return /** @type {any} */ (new Anthropic());
  return /** @type {any} */ (
    createOpenAiCompatibleClient({
      apiKey: config.llm.apiKey,
      baseUrl: config.llm.baseUrl,
      extraBody: config.llm.extraBody,
      ...overrides,
    })
  );
}
