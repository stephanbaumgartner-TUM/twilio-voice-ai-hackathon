// @ts-check
import Fastify from "fastify";
import fastifyFormBody from "@fastify/formbody";
import fastifyWebsocket from "@fastify/websocket";
import { config } from "./config.js";
import { createLimits } from "./limits.js";
import { createRejectionLog, handleRelaySocket } from "./relay.js";
import { createLlmClient } from "./llm/index.js";
import { createSignatureCheck, resolveSignatureSettings } from "./security/twilio-signature.js";
import { RESTART_LINE, estimateSpeechMs } from "./call/session.js";
import { rejectTwiml, relayTwiml, sayAndHangupTwiml } from "./twiml.js";
import { callerKey as keyOf, logError, logEvent } from "./log.js";
import { START_MOOD } from "./characters/customer-dana.js";
import { createCallPlanner } from "./call/plan.js";
import { chooseScenario, loadScenarioCatalog } from "./scenarios/index.js";
import { createShiftReports } from "./shift/reports.js";
import { registerShiftRoutes } from "./shift/routes.js";
import { registerBrowserCallRoutes } from "./browser-call/routes.js";

/** The shortest secret that guards the team view of `/live`. */
const MIN_TEAM_VIEW_TOKEN_LENGTH = 16;

/** Largest WebSocket message accepted on `/ws`. */
export const MAX_WS_MESSAGE_BYTES = 64 * 1024;

/** How long running calls get to finish on their own once the server was told to stop. */
export const SHUTDOWN_GRACE_MS = 15_000;
/** How long the spoken farewell and its `end` may take: the estimated playback of the sentence plus two seconds. */
export const SHUTDOWN_FAREWELL_MS = estimateSpeechMs(RESTART_LINE) + 2_000;
/** How long a socket gets to answer the close handshake before it is cut. */
export const SHUTDOWN_CLOSE_MS = 2_000;
/** How long the server waits for its own closing after that, so a connection that hangs cannot hold up the exit. */
export const SHUTDOWN_SERVER_CLOSE_MS = SHUTDOWN_CLOSE_MS + 500;

/**
 * @param {object} [options]
 * @param {import("./llm/types.js").ModelClient} [options.client] Shared by all calls. Tests pass a scripted one.
 *   Omitted: the client of the configured provider, which needs its API key.
 * @param {boolean} [options.voiceAudition] `VOICE_AUDITION`: calls only play the voice audition (src/voices.js), no model. Default: the configuration.
 * @param {Parameters<typeof handleRelaySocket>[2]} [options.session] Clock and timing of the call session. Tests inject theirs.
 * @param {ReturnType<typeof createLimits>} [options.limits] Call duration, concurrency and minute budgets. Tests inject theirs.
 * @param {import("./security/twilio-signature.js").SignatureSettings} [options.signature] From `resolveSignatureSettings`. Default: the environment.
 * @param {Parameters<typeof createRejectionLog>[0]} [options.rejectionLog] Clock and interval of the throttled `call_rejected` line. Tests inject theirs.
 * @param {ReturnType<typeof createShiftReports>} [options.shiftReports] The shift reports (src/shift/). Tests inject theirs.
 * @param {readonly string[]} [options.teamNumbers] Calls from these numbers are the ones the `/live` video mode shows.
 *   Default: `TEAM_TEST_NUMBERS`. Only a flag per report is kept, never the number.
 * @param {import("./memory/store.js").MemoryStore | null} [options.memory] What the service remembers about callers (src/memory/).
 *   Without it every caller is a first-time caller and nothing is stored. `src/server.js` passes the real store.
 * @param {string} [options.teamViewToken] Secret of `/live?team=<token>`. Default: `TEAM_VIEW_TOKEN`. Shorter than
 *   sixteen characters counts as unset. The video mode needs team numbers and this token.
 * @param {Partial<Omit<Parameters<typeof registerShiftRoutes>[1], "reports" | "teamToken">>} [options.shiftPages] Rate limits and stream caps of the public pages. Tests inject theirs.
 * @param {import("./scenarios/index.js").ScenarioCatalog} [options.scenarios] The cases a call may play (src/scenarios/).
 *   Default: the built-in case plus the files of `SCENARIO_DIR`; a bad file or an unknown `SCENARIO_FORCE` throws here, at startup.
 * @param {Partial<Parameters<typeof registerBrowserCallRoutes>[1]>} [options.browserCall] The browser call `/call`.
 *   Default: the `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY`, `TWILIO_API_SECRET` and `TWILIO_TWIML_APP_SID` settings; off unless all four are set.
 */
export function buildApp({
  client = createLlmClient(config.llm),
  voiceAudition = config.voiceAudition,
  session,
  limits = createLimits(),
  signature = resolveSignatureSettings({
    mode: config.twilio.signatureMode,
    wsMode: config.twilio.signatureWsMode,
    authToken: config.twilio.authToken,
    publicHost: config.publicHost,
  }),
  rejectionLog,
  shiftReports = createShiftReports(),
  memory = null,
  teamNumbers = config.teamTestNumbers,
  teamViewToken = config.teamViewToken,
  shiftPages = {},
  scenarios = loadScenarioCatalog(config.scenarios),
  browserCall = {},
} = {}) {
  const teamKeys = new Set(teamNumbers.map((number) => keyOf(number)));
  if (teamViewToken && teamViewToken.length < MIN_TEAM_VIEW_TOKEN_LENGTH) {
    logEvent("config_warning", { reason: `TEAM_VIEW_TOKEN is shorter than ${MIN_TEAM_VIEW_TOKEN_LENGTH} characters: the team view of /live is off` }, "warn");
  } else if (teamViewToken && teamKeys.size === 0) {
    logEvent("config_warning", { reason: "TEAM_VIEW_TOKEN is set but TEAM_TEST_NUMBERS is empty: the team view of /live is off" }, "warn");
  }
  const teamToken = teamKeys.size > 0 && teamViewToken.length >= MIN_TEAM_VIEW_TOKEN_LENGTH ? teamViewToken : "";
  const checkSignature = createSignatureCheck(signature);
  const planner = createCallPlanner({ memory });
  const app = Fastify();
  app.register(fastifyFormBody);
  // ConversationRelay messages are small JSON (a prompt is a sentence); the ws default of 100 MiB would let one frame fill the memory.
  // A larger message closes the socket with 1009 before any of it is parsed.
  app.register(fastifyWebsocket, { options: { maxPayload: MAX_WS_MESSAGE_BYTES } });

  /** Set once shutdown starts: no new calls from then on. */
  let draining = false;
  /** @type {Map<import("ws").WebSocket, ReturnType<typeof handleRelaySocket>>} One socket per running call. */
  const calls = new Map();
  const logRejected = createRejectionLog(rejectionLog);

  // Only status and uptime: nothing here may reveal anything about calls or settings.
  app.get("/health", async () => ({ status: "ok", uptimeSeconds: Math.round(process.uptime()) }));

  // Shift report pages and the live stream. Public, read-only, no model and no Twilio call behind them.
  registerShiftRoutes(app, { reports: shiftReports, teamToken, ...shiftPages });

  // The browser call page and its token endpoint. Only with all four settings; the call itself goes through /twiml below.
  registerBrowserCallRoutes(app, { settings: config.browserCall, ...browserCall });

  // Twilio requests this when a call comes in (set it as the number's voice webhook). POST only: Twilio's default
  // for voice webhooks; any other method gets the plain 405 below and touches no counter.
  app.post("/twiml", async (request, reply) => {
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
    if (signature.refuseCalls) {
      // Public deployment without a token: nothing can be told apart from abuse, so no call reaches the limits.
      reply.type("text/xml").send(rejectTwiml());
      return;
    }
    if (draining) {
      // An error status makes Twilio try the number's fallback URL instead.
      reply.code(503).header("retry-after", "5").send();
      return;
    }
    // A real call always has a SID. Without one the request is not a call: rejected before it can count anywhere.
    const form = /** @type {{ CallSid?: unknown, From?: unknown } | undefined} */ (request.body) ?? {};
    if (typeof form.CallSid !== "string" || form.CallSid === "") {
      reply.type("text/xml").send(rejectTwiml());
      return;
    }
    // Over a limit: no ConversationRelay. The first refusal per caller and day is spoken, the rest are rejected unbilled.
    const admission = limits.admit({ callSid: form.CallSid, from: form.From });
    if (admission.action !== "allow") {
      const xml = admission.action === "say" ? sayAndHangupTwiml(admission.sentence) : rejectTwiml();
      reply.type("text/xml").send(xml);
      return;
    }
    const host = config.publicHost || request.host;
    if (voiceAudition) {
      // The audition plays no shift: no memory read, no greeting and no plan, so nothing waits in the planner for a claim.
      reply.type("text/xml").send(relayTwiml(host, { audition: true }));
      return;
    }
    // The caller's memory decides the greeting (a bounded read; on failure it is the first-time greeting).
    const plan = await planner.prepare(form.CallSid, form.From);
    reply.type("text/xml").send(relayTwiml(host, { greeting: plan.greeting, audition: false }));
  });

  // Any other method: a plain 405, before any check, counter or log line.
  app.route({
    method: ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"],
    url: "/twiml",
    handler: async (_request, reply) => {
      reply.code(405).header("allow", "POST").send();
    },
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
      socket.on("close", () => calls.delete(socket));
      calls.set(
        socket,
        handleRelaySocket(
          socket,
          client,
          { maxCallMs: limits.maxCallMs, closingLeadMs: limits.closingLeadMs, maxModelRequests: limits.maxModelRequests, audition: voiceAudition, supervisorVoice: config.relay.voices.supervisor, voiceBands: config.relay.voiceBands, rewind: config.rewind, ...session },
          {
            admit: (callSid) => limits.connect(callSid),
            onClose: (callSid, summary) => limits.end(callSid, undefined, summary),
            onRejected: logRejected,
            chooseScenario: (_from, plan) => chooseScenario(scenarios, plan?.customer.scenario),
            startShift: (from, scenario) =>
              shiftReports.start({ team: teamKeys.size > 0 && teamKeys.has(keyOf(from)), startMood: scenario?.startMood ?? START_MOOD }),
            startCall: (callSid, from) => ({ plan: planner.claim(callSid, from), memory }),
          },
        ),
      );
    });
  });

  /**
   * Graceful shutdown: refuse new calls, give running calls up to `graceMs` to
   * finish, then end the rest: the caller hears a spoken sentence, then `end` hands the call back to Twilio.
   * Calls still open `farewellMs` later get `end` and are closed.
   *
   * The three steps together (`SHUTDOWN_GRACE_MS`, `SHUTDOWN_FAREWELL_MS`, `SHUTDOWN_SERVER_CLOSE_MS`) and the
   * second the database may take to close stay below the thirty seconds a host gives a stopping process;
   * `test/shutdown.test.js` guards that.
   *
   * @param {object} [options]
   * @param {number} [options.graceMs]
   * @param {number} [options.farewellMs] How long the spoken sentence and `end` may take.
   * @param {number} [options.minimumOpenMs] How long the server stays open at least, for a call that is still on its way. Tests shorten it.
   */
  async function drain({ graceMs = SHUTDOWN_GRACE_MS, farewellMs = SHUTDOWN_FAREWELL_MS, minimumOpenMs = 3_000 } = {}) {
    draining = true;
    const started = Date.now();
    const deadline = started + graceMs;
    // A call answered by /twiml just before shutdown opens its WebSocket a moment later,
    // so stay open for a short window even when no call is running.
    const minimumOpen = started + Math.min(minimumOpenMs, graceMs);
    while ((calls.size > 0 || Date.now() < minimumOpen) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, graceMs)));
    }
    // A running call hears why it ends, then "end" hands it back to Twilio (a bare close would make the call fail).
    // Only a call with a session says something; the others are closed right away.
    /** @type {import("ws").WebSocket[]} */
    const speaking = [];
    for (const [socket, call] of calls) {
      try {
        if (call.endForRestart()) speaking.push(socket);
      } catch (error) {
        // One call that cannot say goodbye must not keep the others from hearing theirs.
        logError("shutdown", error);
      }
    }
    const farewellDeadline = Date.now() + farewellMs;
    while (speaking.some((socket) => calls.has(socket)) && Date.now() < farewellDeadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, farewellMs)));
    }
    for (const [socket, call] of calls) {
      // Whoever is still here without an `end` (a call that connected during the farewell, one whose sentence
      // is not over, one whose farewell failed) is handed back to Twilio as well, so the call does not end as failed.
      try {
        call.end();
      } catch (error) {
        logError("shutdown", error);
      }
      socket.close(1001, "Server restarting");
      // Do not wait for a close handshake that never comes: the host kills the process soon.
      setTimeout(() => socket.terminate(), SHUTDOWN_CLOSE_MS).unref();
    }
    await Promise.race([app.close(), new Promise((resolve) => setTimeout(resolve, SHUTDOWN_SERVER_CLOSE_MS).unref())]);
  }

  return Object.assign(app, { drain, shiftReports });
}
