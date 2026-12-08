// @ts-check
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { logError, logEvent } from "./log.js";

const app = buildApp();

try {
  // 0.0.0.0 so the server is reachable inside containers and on hosting platforms, not only on localhost.
  await app.listen({ port: config.port, host: "0.0.0.0" });
  logEvent("server_started", { port: config.port, model: config.llm.model });
} catch (error) {
  logError("startup", error);
  process.exit(1);
}

// Hosting platforms send SIGTERM before a restart or redeploy (Render waits 30 seconds by default).
process.once("SIGTERM", async () => {
  logEvent("shutdown_started", { reason: "SIGTERM: refusing new calls and letting running calls finish" });
  try {
    await app.drain({ graceMs: 25_000 });
    process.exit(0);
  } catch (error) {
    logError("shutdown", error);
    process.exit(1);
  }
});
