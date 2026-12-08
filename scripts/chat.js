// @ts-check
// Talk to a character in the terminal, without Twilio and without paying for a call.
// Runs the same Conversation as a phone call, so prompt changes can be tried here first.
//
//   npm run chat                 the customer, Dana
//   npm run chat -- supervisor   the supervisor; type /debrief for a sample debrief
//
// With the customer, /mood <0-10> sets the mood note sent with the next turns. Until the
// mood engine exists the mood does not change by itself, and the stage line is printed, not hidden.
import { createInterface } from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import { Conversation } from "../src/agent.js";
import { danaCharacter, supervisorCharacter } from "../src/characters/index.js";
import * as dana from "../src/characters/customer-dana.js";
import * as supervisor from "../src/characters/supervisor.js";

const choice = process.argv[2] ?? "customer";
if (!["customer", "supervisor"].includes(choice)) {
  console.error("Usage: npm run chat -- [customer|supervisor]");
  process.exit(1);
}
const isCustomer = choice === "customer";
const name = isCustomer ? dana.NAME : supervisor.NAME;

const conversation = new Conversation({
  ...(isCustomer ? danaCharacter() : supervisorCharacter()),
  client: new Anthropic(),
  say: (token, last) => process.stdout.write(last ? "\n" : token),
});

/** @type {import("../src/characters/supervisor.js").ShiftSummary} */
const sampleShift = {
  outcome: "resolved",
  startMood: 7,
  endMood: 2,
  moodCurve: [6, 4, 2],
  signals: { apology: 1, restated_problem: 1, ownership: 1, concrete_step: 1, policy_recital: 1 },
};

let mood = dana.START_MOOD;
console.log(isCustomer ? `${name}: ${dana.OPENING_LINE}` : `${name}: ${supervisor.FIRST_TIME_GREETING}`);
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
  if (isCustomer) await conversation.respond(dana.withMoodNote(mood, text));
  else await conversation.respond(text === "/debrief" ? supervisor.debriefRequest(sampleShift) : text);
}
