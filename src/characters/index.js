// @ts-check
import { config } from "../config.js";
import * as dana from "./customer-dana.js";
import * as supervisor from "./supervisor.js";

/**
 * Everything a `Conversation` needs to play one character, except the per-call parts.
 *
 * @typedef {object} CharacterOptions
 * @property {string} system
 * @property {string} model
 * @property {number} maxTokens
 * @property {Record<string, unknown>} requestOptions
 * @property {{ error: string, noAnswer: string }} lines
 * @property {{ role: "user" | "assistant", content: string }[]} seed
 */

/**
 * The supervisor. She has no tools and no seed: her greeting is part of the TwiML.
 *
 * @returns {CharacterOptions}
 */
export function supervisorCharacter() {
  return {
    ...modelOptions(),
    maxTokens: Math.min(config.llm.maxTokens, supervisor.SUPERVISOR_MAX_TOKENS),
    system: supervisor.SYSTEM_PROMPT,
    lines: { error: supervisor.ERROR_LINE, noAnswer: supervisor.NO_ANSWER_LINE },
    seed: [],
  };
}

/**
 * Customer one. Her history starts with her opening line, so her first model
 * request already answers the caller.
 *
 * @param {dana.Previous} [previous] The result of the caller's last shift with her. Chosen once, when the call starts.
 * @returns {CharacterOptions}
 */
export function danaCharacter(previous) {
  return {
    ...modelOptions(),
    system: dana.systemPrompt(previous),
    lines: { error: dana.ERROR_LINE, noAnswer: dana.NO_ANSWER_LINE },
    seed: dana.seed(previous),
  };
}

function modelOptions() {
  return {
    model: config.llm.model,
    maxTokens: config.llm.maxTokens,
    requestOptions: config.llm.requestOptions,
  };
}
