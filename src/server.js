// @ts-check
import { buildApp } from "./app.js";
import { config } from "./config.js";

const app = buildApp();

try {
  // 0.0.0.0 so the server is reachable inside containers and on hosting platforms, not only on localhost.
  await app.listen({ port: config.port, host: "0.0.0.0" });
  console.log(`Voice agent listening on port ${config.port} (model: ${config.llm.model})`);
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
