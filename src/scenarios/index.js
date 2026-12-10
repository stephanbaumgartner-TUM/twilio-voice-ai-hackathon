// @ts-check
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LIMITS, NAME_PATTERN, validateScenario } from "./format.js";
import { doubleCharge } from "./double-charge.js";
import { lateDelivery } from "./late-delivery.js";
import { wrongPlant } from "./wrong-plant.js";

/** @typedef {import("./format.js").Scenario} Scenario */

/** The scenarios the code brings along, one per customer character. The first is the default. */
export const BUILT_IN = [lateDelivery, doubleCharge, wrongPlant];

/**
 * Every scenario this process can play, and the one it is forced to play, if any.
 *
 * @typedef {object} ScenarioCatalog
 * @property {ReadonlyMap<string, Scenario>} byName Built-in ids and file names.
 * @property {Scenario | null} forced The scenario `SCENARIO_FORCE` names, or null.
 */

/**
 * Reads the scenario files of `dir` and checks them. Throws on the first problem, with a message that names
 * the setting or the file, the field and the reason, and never repeats text from a file.
 *
 * @param {string} dir
 * @returns {Scenario[]}
 */
export function loadScenarioDir(dir) {
  /** @type {import("node:fs").Dirent[]} */
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    throw new Error("SCENARIO_DIR must be a folder that exists and can be read");
  }
  const files = entries.filter((entry) => entry.name.endsWith(".json")).map((entry) => {
    // Links are never followed, so a link would silently not load: say so instead.
    if (!entry.isFile()) throw new Error(`Scenario file ${entry.name}: must be a regular file, not a link or folder`);
    return entry.name;
  }).sort();
  if (files.length > LIMITS.files) throw new Error(`SCENARIO_DIR holds more than ${LIMITS.files} scenario files`);
  return files.map((file) => {
    const name = file.slice(0, -".json".length);
    if (!NAME_PATTERN.test(name)) {
      throw new Error(`Scenario file ${file}: the file name must be lower case letters, digits and dashes, start with a letter and have at most 40 characters before .json`);
    }
    if (BUILT_IN.some((scenario) => scenario.id === name)) {
      throw new Error(`Scenario file ${file}: the name is taken by a built-in scenario`);
    }
    const path = join(dir, file);
    if (lstatSync(path).size > LIMITS.fileBytes) throw new Error(`Scenario file ${file}: the file is larger than ${LIMITS.fileBytes} bytes`);
    let parsed;
    try {
      // Editors on Windows may start the file with a byte order mark.
      parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      throw new Error(`Scenario file ${file}: the file is not valid JSON`);
    }
    return validateScenario(parsed, name);
  });
}

/**
 * Builds the catalog from the settings `SCENARIO_DIR` and `SCENARIO_FORCE`. Called once at startup, so a bad file
 * or an unknown name stops the service before it takes a call.
 *
 * @param {{ dir?: string, force?: string }} [settings] `config.scenarios`.
 * @returns {ScenarioCatalog}
 */
export function loadScenarioCatalog({ dir = "", force = "" } = {}) {
  const loaded = dir ? loadScenarioDir(dir) : [];
  const byName = new Map([...BUILT_IN, ...loaded].map((scenario) => [scenario.id, scenario]));
  let forced = null;
  if (force) {
    forced = byName.get(force) ?? null;
    if (!forced) throw new Error(`SCENARIO_FORCE names no scenario. Known names: ${[...byName.keys()].join(", ")}`);
  }
  return { byName, forced };
}

/**
 * Which scenario a call plays. The one place that decides.
 *
 * The forced scenario (`SCENARIO_FORCE`) wins. Otherwise the case of the customer the call plan chose (the levels of
 * `src/call/levels.js` over `CUSTOMERS` in `src/call/plan.js`), looked up by its scenario id; an unknown id or no plan
 * gives the built-in default.
 *
 * @param {ScenarioCatalog} catalog
 * @param {string} [planned] The scenario id of the plan's customer.
 * @returns {Scenario}
 */
export function chooseScenario(catalog, planned) {
  if (catalog.forced) return catalog.forced;
  const scenario = planned ? catalog.byName.get(planned) : undefined;
  return scenario ?? /** @type {Scenario} */ (BUILT_IN[0]);
}
