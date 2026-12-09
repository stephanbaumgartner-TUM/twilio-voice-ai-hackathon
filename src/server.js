// @ts-check
import "dotenv/config";
import { startKeepAwake } from "./keep-awake.js";

// Imported inside the try block: a missing key or a malformed setting should end as one clear line, not a stack trace.
// The logger reads the settings itself, so that one line is written by hand, in the logger's shape.
/** @type {ReturnType<typeof import("./app.js").buildApp>} */
let app;
/** @type {typeof import("./config.js").config} */
let config;
/** @type {typeof import("./log.js")} */
let log;
/** @type {import("./security/twilio-signature.js").SignatureSettings} */
let signature;
/** Memory across calls. Not used by the call flow yet; created here so a later ticket can pass it on. @type {import("./memory/store.js").MemoryStore} */
let memory;
/** @type {Awaited<ReturnType<typeof import("./limits-store.js").createCounterStore>>} */
let limitsStore;
try {
  ({ config } = await import("./config.js"));
  log = await import("./log.js");
  const { resolveSignatureSettings } = await import("./security/twilio-signature.js");
  signature = resolveSignatureSettings({
    mode: config.twilio.signatureMode,
    wsMode: config.twilio.signatureWsMode,
    authToken: config.twilio.authToken,
    publicHost: config.publicHost,
  });
  const { createMemoryStore } = await import("./memory/store.js");
  memory = createMemoryStore(config.memory);
  // The limit counters survive a restart when a database is configured (src/limits-store.js).
  const { createCounterStore } = await import("./limits-store.js");
  limitsStore = await createCounterStore(config.memory);
  const { createLimits } = await import("./limits.js");
  const { buildApp } = await import("./app.js");
  app = buildApp({ signature, limits: createLimits({ store: limitsStore }) });
} catch (error) {
  // Startup errors are ours and name the setting, never its value.
  const reason = error instanceof Error ? error.message : "unknown error";
  console.error(JSON.stringify({ level: "error", time: new Date().toISOString(), event: "config_error", reason }));
  process.exit(1);
}
const { logError, logEvent } = log;
if (signature.warning) logEvent("config_warning", { reason: signature.warning }, "warn");

try {
  // 0.0.0.0 so the server is reachable inside containers and on hosting platforms, not only on localhost.
  await app.listen({ port: config.port, host: "0.0.0.0" });
  const { mode, wsMode } = signature;
  logEvent("server_started", {
    port: config.port,
    model: config.llm.model,
    signatureMode: mode === wsMode ? mode : `${mode}, /ws ${wsMode}`,
  });
} catch (error) {
  logError("startup", error);
  process.exit(1);
}

// Optional: on a free host the service asks itself for /health, which counts as outbound traffic and
// keeps it from sleeping. Off unless KEEP_AWAKE_SECONDS is set.
const keepAwake = startKeepAwake({ seconds: config.keepAwakeSeconds, host: config.publicHost, log: logEvent });

// Hosting platforms send SIGTERM before a restart or redeploy. Up to 15 seconds of grace, then the farewell
// sentence and `end` (see `drain` in app.js): that fits into 30 seconds, which Render waits by default and which
// Railway waits when RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30 is set (its default is 0, see docs/deploy.md).
process.once("SIGTERM", async () => {
  keepAwake.stop(); // no request of ours during shutdown
  logEvent("shutdown_started", { reason: "SIGTERM: refusing new calls and letting running calls finish" });
  try {
    await app.drain();
    await memory.close();
    await limitsStore.close?.(); // writes the last counts
    process.exit(0);
  } catch (error) {
    logError("shutdown", error);
    process.exit(1);
  }
});

// Creates the tables and deletes data older than 90 days. Never throws and gives up after one second,
// so an unreachable database cannot stop the service. Repeated once a day: a process that runs for
// weeks still forgets old data, and a free database that sees a query every day is not archived for
// inactivity (Turso archives a free database after 10 days without use).
await memory.init();
setInterval(() => void memory.init(), 24 * 60 * 60 * 1000).unref();
