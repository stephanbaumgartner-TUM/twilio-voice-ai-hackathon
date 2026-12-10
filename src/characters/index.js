// @ts-check
import { config } from "../config.js";
import { lateDelivery } from "../scenarios/late-delivery.js";
import * as dana from "./customer-dana.js";
import * as june from "./customer-june.js";
import * as walter from "./customer-walter.js";
import * as supervisor from "./supervisor.js";
import { CUSTOMER_MAX_TOKENS } from "./customer-rules.js";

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
 * The customer characters, by the `temperament` a scenario names (src/scenarios/format.js `TEMPERAMENTS`).
 *
 * @type {Record<import("../scenarios/format.js").Scenario["temperament"], import("./customer-rules.js").CustomerModule>}
 */
export const CUSTOMERS = { dana, walter, june };

/**
 * The customer character that plays a case.
 *
 * @param {import("../scenarios/format.js").Scenario} [scenario] Default: the built-in case of customer one.
 * @returns {import("./customer-rules.js").CustomerModule}
 */
export function customerFor(scenario = lateDelivery) {
  return CUSTOMERS[scenario.temperament] ?? dana;
}

/**
 * The customer of a case. The history starts with the opening line, so the first model request already answers the
 * caller.
 *
 * @param {import("../scenarios/format.js").Scenario} [scenario] The case of this call. Default: the built-in one.
 * @param {dana.Previous} [previous] The result of the caller's last shift with this customer in this case. Chosen once,
 *   when the call starts. Only a customer's own built-in case has a returning-caller prompt and opening line; a file
 *   case ignores it.
 * @returns {CharacterOptions}
 */
export function customerCharacter(scenario = lateDelivery, previous = null) {
  const customer = customerFor(scenario);
  const builtIn = scenario === customer.SCENARIO;
  return {
    ...modelOptions(),
    maxTokens: Math.min(config.llm.maxTokens, CUSTOMER_MAX_TOKENS),
    system: builtIn ? customer.systemPrompt(previous) : customer.buildSystemPrompt(scenario),
    lines: { error: customer.ERROR_LINE, noAnswer: scenario.source === "file" ? customer.NO_ANSWER_LINE_ANY_CASE : customer.NO_ANSWER_LINE },
    seed: customer.seed(scenario.startMood, customerOpeningLine(scenario, previous)),
  };
}

/**
 * What the customer says the moment the call is put through: a returning caller of the customer's own built-in case
 * hears a line about last time.
 *
 * @param {import("../scenarios/format.js").Scenario} [scenario]
 * @param {dana.Previous} [previous]
 */
export function customerOpeningLine(scenario = lateDelivery, previous = null) {
  const customer = customerFor(scenario);
  return scenario === customer.SCENARIO ? customer.openingLine(previous) : scenario.openingLine;
}

/** Customer one in a case: the same as `customerCharacter`, kept under her name. */
export const danaCharacter = customerCharacter;
/** Customer one's opening line: the same as `customerOpeningLine`, kept under her name. */
export const danaOpeningLine = customerOpeningLine;

function modelOptions() {
  return {
    model: config.llm.model,
    maxTokens: config.llm.maxTokens,
    requestOptions: config.llm.requestOptions,
  };
}
