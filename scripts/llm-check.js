// @ts-check
// Sends one short request to the configured model provider and reports latency and rate-limit headers.
// Run it before a real call: `npm run llm:check`. It costs one tiny request and no Twilio credit.
// Loads `.env` first: the settings module reads the environment when it is imported.
import "dotenv/config";

// Imported inside the try block: the logger reads the settings, and a malformed setting should end as one clear line.
/** @type {typeof import("../src/log.js").errorSummary | undefined} */
let errorSummary;
try {
  const { config } = await import("../src/config.js");
  ({ errorSummary } = await import("../src/log.js"));
  const { createLlmClient } = await import("../src/llm/index.js");
  const { llm } = config;
  const client = createLlmClient(llm);

  const started = performance.now();
  const stream = client.messages.stream({
    ...llm.requestOptions,
    model: llm.model,
    max_tokens: llm.maxTokens,
    system: "You are a voice assistant on a phone call. Answer in one short spoken sentence.",
    messages: [{ role: "user", content: "Say hello and tell me you can hear me." }],
  });
  let firstText = 0;
  let length = 0;
  stream.on("text", (delta) => {
    firstText ||= performance.now() - started;
    length += delta.length;
  });
  const { usage } = await stream.finalMessage();
  const total = performance.now() - started;

  const host = llm.provider === "anthropic" ? "api.anthropic.com" : new URL(llm.baseUrl).host;
  console.log(`Provider: ${llm.provider} (${host})${stream.servedBy === "fallback" ? ", answered by the fallback" : ""}`);
  console.log(`Model: ${llm.model}`);
  if (length === 0) throw new Error("The model answered without any text");
  console.log(`Reply: ${length} characters`);
  console.log(`Time to first text: ${Math.round(firstText)} ms`);
  console.log(`Total: ${Math.round(total)} ms`);
  console.log(usage ? `Tokens: ${usage.input_tokens} in, ${usage.output_tokens} out` : "Tokens: not reported");
  const limits = [...(stream.responseHeaders?.entries() ?? [])].filter(
    ([name]) => name === "retry-after" || name.startsWith("x-ratelimit-"),
  );
  console.log(limits.length > 0 ? "Rate-limit headers:" : "Rate-limit headers: none sent");
  for (const [name, value] of limits) console.log(`  ${name}: ${value}`);
} catch (error) {
  // Setup errors name a setting; errors of a request are summarised without their message, which can quote the request.
  const request = error instanceof Error && ("provider" in error || "status" in error || error.name === "APIError");
  const summary = request || !(error instanceof Error) ? (errorSummary?.(error) ?? "unknown error") : error.message;
  console.error(`llm:check failed: ${summary}`);
  process.exit(1);
}
