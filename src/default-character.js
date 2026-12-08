// @ts-check
import { config } from "./config.js";
import { ERROR_REPLY, NO_ANSWER_REPLY, buildSystemPrompt } from "./persona.js";
import { runTool, toolDefinitions } from "./tools/index.js";

/**
 * The `Conversation` options that make up the placeholder character and the
 * configured model: everything except the per-call parts (`say`, `client`, `call`).
 *
 * @param {object} [options]
 * @param {boolean} [options.tools] Give the example tool to the model. Only the Anthropic provider
 *   supports tools so far, so that is the default.
 */
export function defaultCharacter({ tools = config.llm.provider === "anthropic" } = {}) {
  return {
    system: buildSystemPrompt({ tools }),
    ...(tools ? { tools: toolDefinitions, runTool } : {}),
    model: config.llm.model,
    maxTokens: config.llm.maxTokens,
    requestOptions: config.llm.requestOptions,
    lines: { error: ERROR_REPLY, noAnswer: NO_ANSWER_REPLY },
  };
}
