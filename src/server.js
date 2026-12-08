// @ts-check
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { logError, logEvent } from "./log.js";
import { resolveSignatureSettings } from "./security/twilio-signature.js";

/** @type {import("./security/twilio-signature.js").SignatureSettings} */
let signature;
try {
  signature = resolveSignatureSettings({
    mode: config.twilio.signatureMode,
    wsMode: config.twilio.signatureWsMode,
    authToken: config.twilio.authToken,
    publicHost: config.publicHost,
  });
} catch (error) {
  // Only our own check of the settings throws here; its message names the setting and never contains a value.
  logEvent("config_error", { reason: error instanceof Error ? error.message : "invalid configuration" }, "error");
  process.exit(1);
}
if (signature.warning) logEvent("config_warning", { reason: signature.warning }, "warn");

const app = buildApp({ signature });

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
