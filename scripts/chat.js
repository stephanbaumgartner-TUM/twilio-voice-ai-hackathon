// @ts-check
// Talk to the agent in the terminal, without Twilio and without paying for a call.
// Runs the same Conversation as a phone call, so prompt and tool changes can be tried here first.
// Loads `.env` first: the settings module reads the environment when it is imported.
import "dotenv/config";
import { createInterface } from "node:readline/promises";

/** @type {import("../src/agent.js").Conversation} */
let conversation;
/** @type {string} */
let greeting;
// Imported inside the try block: a missing key should end as one clear line, not a stack trace.
try {
  const { Conversation } = await import("../src/agent.js");
  const { defaultCharacter } = await import("../src/default-character.js");
  const { config } = await import("../src/config.js");
  const { createLlmClient } = await import("../src/llm/index.js");
  ({ WELCOME_GREETING: greeting } = await import("../src/persona.js"));
  conversation = new Conversation({
    ...defaultCharacter(),
    client: createLlmClient(config.llm),
    say: (token, last) => process.stdout.write(last ? "\n" : token),
  });
} catch (error) {
  console.error(`Cannot start: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exit(1);
}

const terminal = createInterface({ input: process.stdin, output: process.stdout });
console.log(`Agent: ${greeting}`);
console.log("(Type what the caller says. Ctrl+C or Ctrl+D ends the call.)\n");

for await (const line of terminal) {
  if (!line.trim()) continue;
  process.stdout.write("Agent: ");
  await conversation.respond(line);
}
