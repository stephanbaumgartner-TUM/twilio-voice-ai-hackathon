// @ts-check
import Anthropic from "@anthropic-ai/sdk";
import Fastify from "fastify";
import fastifyFormBody from "@fastify/formbody";
import fastifyWebsocket from "@fastify/websocket";
import { config } from "./config.js";
import { handleRelaySocket } from "./relay.js";
import { relayTwiml } from "./twiml.js";

/**
 * @param {object} [options]
 * @param {Parameters<typeof handleRelaySocket>[1]} [options.client] Shared by all calls. Tests pass a scripted one.
 */
export function buildApp({ client = new Anthropic() } = {}) {
  const app = Fastify();
  app.register(fastifyFormBody);
  app.register(fastifyWebsocket);

  app.get("/health", async () => ({ ok: true }));

  // Twilio requests this when a call comes in (set it as the number's voice webhook).
  app.all("/twiml", async (request, reply) => {
    const host = config.publicHost || request.host;
    reply.type("text/xml").send(relayTwiml(host));
  });

  // ConversationRelay connects here, one WebSocket per call.
  app.register(async (scope) => {
    scope.get("/ws", { websocket: true }, (socket) => handleRelaySocket(socket, client));
  });

  return app;
}
