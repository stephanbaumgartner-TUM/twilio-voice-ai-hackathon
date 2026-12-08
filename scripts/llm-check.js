// @ts-check
// Checks the model provider with the team's key: lists the models the key can use, picks the model, sends one short
// request and prints the time to the first text. Never prints the key. Uses one request of the daily allowance.
//
//   npm run llm:check
import "dotenv/config";
import { config } from "../src/config.js";
import { createOpenAiCompatibleClient, pickFlashLite } from "../src/llm/openai-compatible.js";

if (config.llm.provider !== "openai-compatible") {
  console.error("llm:check checks the OpenAI-compatible provider. Set LLM_API_KEY (and no LLM_PROVIDER).");
  process.exit(1);
}
/** @type {{ firstTokenMs: number | null, totalMs: number } | null} */
let timing = null;
const client = createOpenAiCompatibleClient({
  apiKey: config.llm.apiKey,
  baseUrl: config.llm.baseUrl,
  extraBody: config.llm.extraBody,
  onTiming: (sample) => (timing = sample),
});
const ids = await client.models.list();
const flashLite = ids.filter((id) => id.includes("flash-lite"));
console.log(`Models with flash-lite in the name: ${flashLite.join(", ") || "none"}`);
const model = process.env.LLM_MODEL || pickFlashLite(ids);
if (!model) {
  console.error("No Flash-Lite model found. Set LLM_MODEL.");
  process.exit(1);
}
console.log(`Model: ${model}`);
const stream = client.messages.stream({
  model,
  max_tokens: 60,
  system: "Answer in one short spoken sentence.",
  messages: [{ role: "user", content: "Say hello to a new support agent." }],
});
const message = await stream.finalMessage();
const text = message.content[0]?.text ?? "";
const t = /** @type {{ firstTokenMs: number | null, totalMs: number } | null} */ (timing);
console.log(`Time to first text: ${t?.firstTokenMs ?? "none"} ms, whole answer ${t?.totalMs ?? "?"} ms, ${text.split(/\s+/).filter(Boolean).length} words.`);
