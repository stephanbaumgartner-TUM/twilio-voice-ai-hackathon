// @ts-check
import Fastify from "fastify";
import fastifyFormBody from "@fastify/formbody";
import fastifyWebsocket from "@fastify/websocket";
import { config } from "./config.js";
import { createLimits } from "./limits.js";
import { handleRelaySocket } from "./relay.js";
import { createLlmClient } from "./llm/index.js";
import { createSignatureCheck, resolveSignatureSettings } from "./security/twilio-signature.js";
import { rejectTwiml, relayTwiml, sayAndHangupTwiml } from "./twiml.js";

/**
 * @param {object} [options]
 * @param {import("./llm/types.js").ModelClient} [options.client] Shared by all calls. Tests pass a scripted one.
 *   Omitted: the client of the configured provider, which needs its API key.
 * @param {Parameters<typeof handleRelaySocket>[2]} [options.session] Clock and timing of the call session. Tests inject theirs.
 * @param {ReturnType<typeof createLimits>} [options.limits] Call duration, concurrency and minute budgets. Tests inject theirs.
 * @param {import("./security/twilio-signature.js").SignatureSettings} [options.signature] From `resolveSignatureSettings`. Default: the environment.
 */
export function buildApp({
  client = createLlmClient(config.llm),
  session,
  limits = createLimits(),
  signature = resolveSignatureSettings({
    mode: config.twilio.signatureMode,
    wsMode: config.twilio.signatureWsMode,
    authToken: config.twilio.authToken,
    publicHost: config.publicHost,
  }),
} = {}) {
  const checkSignature = createSignatureCheck(signature);
  const app = Fastify();
  app.register(fastifyFormBody);
  app.register(fastifyWebsocket);

  /** Set once shutdown starts: no new calls from then on. */
  let draining = false;
  /** @type {Set<import("ws").WebSocket>} One socket per running call. */
  const calls = new Set();

  // Only status and uptime: nothing here may reveal anything about calls or settings.
  app.get("/health", async () => ({ status: "ok", uptimeSeconds: Math.round(process.uptime()) }));

  // Twilio requests this when a call comes in (set it as the number's voice webhook).
  app.all("/twiml", async (request, reply) => {
    // Before anything else: an unsigned request must not learn that the server is draining or use up a limit.
    const allowed = checkSignature({
      route: "/twiml",
      headers: request.headers,
      pathAndQuery: request.raw.url ?? "/twiml",
      fields: request.body,
    });
    if (!allowed) {
      reply.code(403).send();
      return;
    }
    if (draining) {
      // An error status makes Twilio try the number's fallback URL instead.
      reply.code(503).header("retry-after", "5").send();
      return;
    }
    // Over a limit: no ConversationRelay. The first refusal per caller and day is spoken, the rest are rejected unbilled.
    const form = /** @type {{ CallSid?: unknown, From?: unknown } | undefined} */ (request.body) ?? {};
    const admission = limits.admit({ callSid: form.CallSid, from: form.From });
    if (admission.action !== "allow") {
      const xml = admission.action === "say" ? sayAndHangupTwiml(admission.sentence) : rejectTwiml();
      reply.type("text/xml").send(xml);
      return;
    }
    const host = config.publicHost || request.host;
    reply.type("text/xml").send(relayTwiml(host));
  });

  // ConversationRelay connects here, one WebSocket per call.
  app.register(async (scope) => {
    /**
     * Runs before the upgrade, so a refused handshake is a plain 403 and no `setup` is ever processed.
     * @param {import("fastify").FastifyRequest} request
     * @param {import("fastify").FastifyReply} reply
     */
    const checkHandshake = async (request, reply) => {
      const allowed = checkSignature({
        route: "/ws",
        headers: request.headers,
        pathAndQuery: request.raw.url ?? "/ws",
      });
      if (!allowed) return reply.code(403).send();
    };
    scope.get("/ws", { websocket: true, preValidation: checkHandshake }, (socket) => {
      calls.add(socket);
      socket.on("close", () => calls.delete(socket));
      handleRelaySocket(
        socket,
        client,
        { maxCallMs: limits.maxCallMs, closingLeadMs: limits.closingLeadMs, ...session },
        { onSetup: (callSid) => limits.connected(callSid), onClose: (callSid, summary) => limits.end(callSid, undefined, summary) },
      );
    });
  });

  /**
   * Graceful shutdown: refuse new calls, give running calls up to `graceMs` to
   * finish, then end the rest cleanly and close the server.
   *
   * @param {object} [options]
   * @param {number} [options.graceMs]
   */
  async function drain({ graceMs = 25_000 } = {}) {
    draining = true;
    const started = Date.now();
    const deadline = started + graceMs;
    // A call answered by /twiml just before shutdown opens its WebSocket a moment later,
    // so stay open for a short window even when no call is running.
    const minimumOpen = started + Math.min(3_000, graceMs);
    while ((calls.size > 0 || Date.now() < minimumOpen) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, graceMs)));
    }
    for (const socket of calls) {
      // "end" hands the call back to Twilio; a bare close would make the call fail.
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: "end" }));
      socket.close(1001, "Server restarting");
      // Do not wait for a close handshake that never comes: the host kills the process soon.
      setTimeout(() => socket.terminate(), 2_000).unref();
    }
    await app.close();
  }

  return Object.assign(app, { drain });
}
