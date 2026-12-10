// @ts-check
// Talk to a character in the terminal, without Twilio and without paying for a call.
// Runs the same Conversation as a phone call, so prompt changes can be tried here first.
//
//   npm run chat                 the customer, Dana
//   SCENARIO_FORCE=double-charge npm run chat   customer two, Walter (wrong-plant: customer three, June)
//   SCENARIO_DIR=scenarios SCENARIO_FORCE=example-internet-outage npm run chat   one of your own scenarios
//   npm run chat -- supervisor   the supervisor; type /debrief for a sample debrief
//
// With the customer, /mood <0-10> sets the mood note sent with the next turns. The chat does not
// run the mood engine: the mood does not change by itself, and the stage line is printed, not hidden.
// Loads `.env` first: the settings module reads the environment when it is imported.
import "dotenv/config";
import { createInterface } from "node:readline/promises";
import { debriefRequest, evaluateShift } from "../src/call/debrief.js";
import { applyTurn, initialMood } from "../src/call/mood.js";

const choice = process.argv[2] ?? "customer";
if (!["customer", "supervisor"].includes(choice)) {
  console.error("Usage: npm run chat -- [customer|supervisor]");
  process.exit(1);
}
const isCustomer = choice === "customer";

/** @type {import("../src/agent.js").Conversation} */
let conversation;
/** The customer character of the case. @type {import("../src/characters/customer-rules.js").CustomerModule} */
let customer;
/** @type {typeof import("../src/characters/supervisor.js")} */
let supervisor;
/** @type {import("../src/scenarios/format.js").Scenario} */
let scenario;
// Imported inside the try block: a missing key or a malformed setting should end as one clear line, not a stack trace.
try {
  const { Conversation } = await import("../src/agent.js");
  const { customerCharacter, customerFor, supervisorCharacter } = await import("../src/characters/index.js");
  const { config } = await import("../src/config.js");
  const { createLlmClient } = await import("../src/llm/index.js");
  supervisor = await import("../src/characters/supervisor.js");
  const { chooseScenario, loadScenarioCatalog } = await import("../src/scenarios/index.js");
  scenario = chooseScenario(loadScenarioCatalog(config.scenarios));
  customer = customerFor(scenario);
  conversation = new Conversation({
    ...(isCustomer ? customerCharacter(scenario) : supervisorCharacter(scenario)),
    client: createLlmClient(config.llm),
    say: (token, last) => process.stdout.write(last ? "\n" : token),
  });
} catch (error) {
  console.error(`Cannot start: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exit(1);
}
const name = isCustomer ? customer.NAME : supervisor.NAME;

/** A sample shift, played through the mood engine like a real one. */
const sampleShift = evaluateShift(
  ["apology", "restated_problem", "ownership, concrete_step"].reduce(
    (state, turn) => applyTurn(state, turn.split(", "), { temperament: customer?.TEMPERAMENT }),
    initialMood(scenario.startMood),
  ),
  "resolved",
  customer?.TEMPERAMENT,
);

let mood = scenario.startMood;
console.log(isCustomer ? `${name}: ${scenario.openingLine}` : `${name}: ${supervisor.FIRST_TIME_GREETING}`);
console.log(
  isCustomer
    ? `(You are the support agent. Mood ${mood}; /mood <0-10> changes it. Ctrl+C or Ctrl+D ends the call.)\n`
    : "(You are the new hire. /debrief plays a sample debrief. Ctrl+C or Ctrl+D ends the call.)\n",
);

const terminal = createInterface({ input: process.stdin, output: process.stdout });
for await (const line of terminal) {
  const text = line.trim();
  if (!text) continue;
  const moodCommand = /^\/mood (\d+)$/.exec(text);
  if (isCustomer && moodCommand) {
    const next = Number(moodCommand[1]);
    if (next <= 10) mood = next;
    console.log(`(mood ${mood})`);
    continue;
  }
  process.stdout.write(`${name}: `);
  if (isCustomer) await conversation.respond(customer.withMoodNote(mood, text));
  else await conversation.respond(text === "/debrief" ? debriefRequest(sampleShift, customer?.NAME) : text);
}
