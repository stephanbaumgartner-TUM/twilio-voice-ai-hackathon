// @ts-check
import { getCurrentTime } from "./time.js";
import { logError } from "../log.js";

/**
 * Facts about the current call, passed to every tool.
 * @typedef {{ callSid?: string, from?: string, to?: string }} CallInfo
 */

/**
 * @typedef {object} VoiceTool
 * @property {import("@anthropic-ai/sdk").Anthropic.Tool} definition What the model sees.
 * @property {(input: unknown, call: CallInfo) => string | Promise<string>} run
 *   Returns the text handed back to the model. Throw to report a failure.
 */

/** Every tool the agent can call. The list is fixed for the lifetime of the process. */
const tools = [getCurrentTime];

export const toolDefinitions = tools.map((tool) => tool.definition);

/**
 * Runs one tool call. Never throws: a failure becomes an error result, so the
 * model can tell the caller what went wrong instead of the call going silent.
 *
 * @param {string} name
 * @param {unknown} input
 * @param {CallInfo} call
 * @returns {Promise<{ content: string, is_error?: true }>}
 */
export async function runTool(name, input, call) {
  const tool = tools.find((candidate) => candidate.definition.name === name);
  if (!tool) return { content: `Unknown tool: ${name}`, is_error: true };
  try {
    return { content: await tool.run(input, call) };
  } catch (error) {
    // `name` is one of our own registered tools here, so it may be logged.
    logError("tool", error, { tool: name });
    return { content: error instanceof Error ? error.message : String(error), is_error: true };
  }
}
