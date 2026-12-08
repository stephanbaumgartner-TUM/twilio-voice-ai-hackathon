// @ts-check
import "dotenv/config";

// Imported inside the try block: a missing key or a malformed setting should end as one clear line, not a stack trace.
/** @type {ReturnType<typeof import("./app.js").buildApp>} */
let app;
/** @type {typeof import("./config.js").config} */
let config;
try {
  ({ config } = await import("./config.js"));
  const { buildApp } = await import("./app.js");
  app = buildApp();
} catch (error) {
  // Startup errors are ours and name the setting, never its value.
  console.error(`Cannot start: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exit(1);
}

try {
  // 0.0.0.0 so the server is reachable inside containers and on hosting platforms, not only on localhost.
  await app.listen({ port: config.port, host: "0.0.0.0" });
  console.log(`Voice agent listening on port ${config.port} (provider: ${config.llm.provider}, model: ${config.llm.model})`);
  console.log("Twilio voice webhook: https://<your-public-host>/twiml");
} catch (error) {
  console.error(error);
  process.exit(1);
}

// Hosting platforms send SIGTERM before a restart or redeploy (Render waits 30 seconds by default).
process.once("SIGTERM", async () => {
  console.log("SIGTERM received, refusing new calls and letting running calls finish");
  try {
    await app.drain({ graceMs: 25_000 });
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
});
