// @ts-check
import { config } from "../config.js";
import { lateDelivery } from "../scenarios/late-delivery.js";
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
 * @param {import("../scenarios/format.js").Scenario} [scenario] The case of this call. Default: the built-in one.
 * @returns {CharacterOptions}
 */
export function supervisorCharacter(scenario = lateDelivery) {
  return {
    ...modelOptions(),
    maxTokens: Math.min(config.llm.maxTokens, supervisor.SUPERVISOR_MAX_TOKENS),
    system: scenario === lateDelivery ? supervisor.SYSTEM_PROMPT : supervisor.buildSystemPrompt(scenario),
    lines: { error: supervisor.ERROR_LINE, noAnswer: supervisor.NO_ANSWER_LINE },
    seed: [],
  };
}

/**
 * Customer one. Her history starts with her opening line, so her first model
 * request already answers the caller.
 *
 * @param {import("../scenarios/format.js").Scenario} [scenario] The case of this call. Default: the built-in one.
 * @returns {CharacterOptions}
 */
export function danaCharacter(scenario = lateDelivery) {
  return {
    ...modelOptions(),
    system: scenario === lateDelivery ? dana.SYSTEM_PROMPT : dana.buildSystemPrompt(scenario),
    lines: { error: dana.ERROR_LINE, noAnswer: scenario.source === "file" ? dana.NO_ANSWER_LINE_ANY_CASE : dana.NO_ANSWER_LINE },
    seed: dana.seed(scenario.startMood, scenario.openingLine),
  };
}

function modelOptions() {
  return {
    model: config.llm.model,
    maxTokens: config.llm.maxTokens,
    requestOptions: config.llm.requestOptions,
  };
}
