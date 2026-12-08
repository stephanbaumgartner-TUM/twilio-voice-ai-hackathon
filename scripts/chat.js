// @ts-check
// Talk to the agent in the terminal, without Twilio and without paying for a call.
// Runs the same Conversation as a phone call, so prompt and tool changes can be tried here first.
import { createInterface } from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import { Conversation } from "../src/agent.js";
import { defaultCharacter } from "../src/default-character.js";
import { WELCOME_GREETING } from "../src/persona.js";

const conversation = new Conversation({
  ...defaultCharacter(),
  client: new Anthropic(),
  say: (token, last) => process.stdout.write(last ? "\n" : token),
});

const terminal = createInterface({ input: process.stdin, output: process.stdout });
console.log(`Agent: ${WELCOME_GREETING}`);
console.log("(Type what the caller says. Ctrl+C or Ctrl+D ends the call.)\n");

for await (const line of terminal) {
  if (!line.trim()) continue;
  process.stdout.write("Agent: ");
  await conversation.respond(line);
}
