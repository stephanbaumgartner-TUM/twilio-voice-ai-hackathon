// @ts-check
import { config } from "./config.js";
import { ERROR_REPLY, NO_ANSWER_REPLY, SYSTEM_PROMPT } from "./persona.js";
import { runTool, toolDefinitions } from "./tools/index.js";

/**
 * The `Conversation` options that make up the placeholder character and the
 * configured model: everything except the per-call parts (`say`, `client`, `call`).
 */
export function defaultCharacter() {
  return {
    system: SYSTEM_PROMPT,
    tools: toolDefinitions,
    runTool,
    model: config.llm.model,
    maxTokens: config.llm.maxTokens,
    requestOptions: config.llm.requestOptions,
    lines: { error: ERROR_REPLY, noAnswer: NO_ANSWER_REPLY },
  };
}
