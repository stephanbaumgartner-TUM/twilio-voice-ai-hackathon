// @ts-check
import { timingSafeEqual } from "node:crypto";
import { createRateLimiter } from "./rate-limit.js";
import { livePage, messagePage, shiftPage } from "./pages.js";
import { REWIND_LINGER_MS, publicRewind, publicRound, publicView } from "./reports.js";

// The public pages of the shift report: `/shift/<code>`, `/live` and its event stream `/live/stream`.
//
// These routes are not behind Twilio's signature check, because a browser calls them. They open no cost path:
// they read the in-memory reports and nothing else, never a model, never Twilio. Protection:
// a rate limit per client address, a second limit on lookups of codes that do not exist (so rotating addresses
// does not help to guess codes), and caps on open event streams.

export const PAGE_RATE_LIMIT = { max: 30, windowMs: 60_000 };
/** Lookups of unknown codes, over all clients. */
export const MISS_RATE_LIMIT = { max: 60, windowMs: 60_000 };
export const MAX_STREAMS = 20;
export const MAX_STREAMS_PER_IP = 3;
/** A stream is closed after this long; the browser reconnects by itself. */
export const STREAM_MAX_MS = 15 * 60_000;
export const HEARTBEAT_MS = 15_000;

const CODE = /^\d{4}$/;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/**
 * The client address for rate limiting. Behind the host's proxy the socket address is the proxy's, so the last
 * `X-Forwarded-For` entry (the one the nearest proxy added) is used when there is one.
 *
 * @param {import("fastify").FastifyRequest} request
 */
function clientAddress(request) {
  const forwarded = request.headers["x-forwarded-for"];
  const last = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").at(-1)?.trim();
  return last || request.ip;
}

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {object} options
 * @param {import("./reports.js").ShiftReports} options.reports
 * @param {string} options.teamToken The secret of the video mode (latest call from a team number): `/live?team=<token>`.
 *   Empty: there is no video mode. Never logged.
 * @param {() => number} [options.now]
 * @param {typeof PAGE_RATE_LIMIT} [options.pageLimit]
 * @param {typeof MISS_RATE_LIMIT} [options.missLimit]
 * @param {number} [options.maxStreams]
 * @param {number} [options.maxStreamsPerIp]
 * @param {number} [options.streamMaxMs]
 * @param {number} [options.heartbeatMs]
 * @param {number} [options.rewindLingerMs] How long a stream for one code waits after the debrief started for the rewind result.
 */
export function registerShiftRoutes(
  app,
  {
    reports,
    teamToken,
    now = Date.now,
    pageLimit = PAGE_RATE_LIMIT,
    missLimit = MISS_RATE_LIMIT,
    maxStreams = MAX_STREAMS,
    maxStreamsPerIp = MAX_STREAMS_PER_IP,
    streamMaxMs = STREAM_MAX_MS,
    heartbeatMs = HEARTBEAT_MS,
    rewindLingerMs = REWIND_LINGER_MS,
  },
) {
  const pages = createRateLimiter({ ...pageLimit, now });
  const misses = createRateLimiter({ ...missLimit, now });
  /** @type {Set<{ ip: string, close: () => void }>} */
  const streams = new Set();

  /**
   * @param {import("fastify").FastifyRequest} request
   * @param {import("fastify").FastifyReply} reply
   * @returns {boolean} False: the request was answered with 429.
   */
  const allow = (request, reply) => {
    if (pages.hit(clientAddress(request))) return true;
    reply.code(429).headers({ ...SECURITY_HEADERS, "retry-after": "60" }).type("text/plain").send("Too many requests. Try again in a minute.");
    return false;
  };

  const teamBuffer = Buffer.from(teamToken);
  /**
   * Whether the query carries the team token. A wrong or missing token is the same as no video mode.
   *
   * @param {unknown} given
   */
  const isTeamToken = (given) => {
    if (teamBuffer.length === 0 || typeof given !== "string") return false;
    const buffer = Buffer.from(given);
    return buffer.length === teamBuffer.length && timingSafeEqual(buffer, teamBuffer);
  };

  /** @param {import("fastify").FastifyReply} reply @param {number} status @param {string} message */
  const notFound = (reply, status, message) => reply.code(status).headers(SECURITY_HEADERS).type("text/html; charset=utf-8").send(messagePage(message));

  app.get("/shift/:code", async (request, reply) => {
    if (!allow(request, reply)) return reply;
    const { code } = /** @type {{ code: string }} */ (request.params);
    const report = CODE.test(code) ? reports.get(code) : null;
    if (!report) {
      // Every miss counts against the shared budget, so guessing codes from many addresses is slow as well.
      if (!misses.hit("all")) return reply.code(429).headers({ ...SECURITY_HEADERS, "retry-after": "60" }).type("text/plain").send("Too many requests. Try again in a minute.");
      return notFound(reply, 404, "No shift report with this code. It may have expired after seven days.");
    }
    return reply.headers(SECURITY_HEADERS).type("text/html; charset=utf-8").send(shiftPage(report));
  });

  app.get("/live", async (request, reply) => {
    if (!allow(request, reply)) return reply;
    const query = /** @type {{ team?: unknown }} */ (request.query ?? {});
    return reply.headers(SECURITY_HEADERS).type("text/html; charset=utf-8").send(livePage({ team: isTeamToken(query.team) }));
  });

  app.get("/live/stream", (request, reply) => {
    if (!allow(request, reply)) return reply;
    const query = /** @type {{ code?: unknown, team?: unknown }} */ (request.query ?? {});
    const wantsTeam = isTeamToken(query.team);
    const code = typeof query.code === "string" && CODE.test(query.code) ? query.code : null;
    if (!wantsTeam && !code) return notFound(reply, 400, "Give a four-digit shift code.");
    if (!wantsTeam && code && !reports.get(code)) {
      if (!misses.hit("all")) return reply.code(429).headers({ ...SECURITY_HEADERS, "retry-after": "60" }).type("text/plain").send("Too many requests. Try again in a minute.");
      return notFound(reply, 404, "No shift with this code.");
    }
    const ip = clientAddress(request);
    const own = [...streams].filter((stream) => stream.ip === ip).length;
    if (streams.size >= maxStreams || own >= maxStreamsPerIp) {
      return reply.code(503).headers({ ...SECURITY_HEADERS, "retry-after": "30" }).type("text/plain").send("Too many people are watching. Try again in a minute.");
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });

    /** @param {string} event @param {unknown} data */
    const send = (event, data) => {
      if (!raw.writableEnded && !raw.destroyed) raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    /** The report whose rounds this stream shows. @type {string | null} */
    let current = code;
    /** @param {import("./reports.js").Report | null} report */
    const snapshot = (report) =>
      send("snapshot", report ? { waiting: false, ...publicView(report, now(), rewindLingerMs) } : { waiting: true, startMood: 0, rounds: [], finished: false, outcome: null, outcomeText: null, tip: null, rewind: null, rewindMayFollow: false });

    const heartbeat = setInterval(() => !raw.writableEnded && raw.write(": ping\n\n"), heartbeatMs);
    const limit = setTimeout(() => stop(), streamMaxMs);
    /** @type {NodeJS.Timeout | null} */
    let lingerTimer = null;
    heartbeat.unref();
    limit.unref();
    const unsubscribe = reports.subscribe((event) => {
      if (wantsTeam && event.type === "start" && event.team) {
        current = event.code;
        snapshot(reports.get(event.code));
        return;
      }
      if (event.code !== current) return;
      if (event.type === "round" && event.round) send("round", publicRound(event.round));
      if (event.type === "end") {
        const report = reports.get(event.code);
        const view = report ? publicView(report, now(), rewindLingerMs) : null;
        send("end", { outcome: event.outcome, outcomeText: view?.outcomeText ?? null, rewindMayFollow: view?.rewindMayFollow ?? false });
        // A stream for one code is done with its shift, unless the rewind may still follow the debrief (then it waits for it, a
        // little while). The team stream waits for the next call.
        if (!wantsTeam) {
          if (view?.rewindMayFollow) { lingerTimer = setTimeout(() => stop(), rewindLingerMs); lingerTimer.unref(); }
          else stop();
        }
      }
      if (event.type === "rewind_settled") {
        send("rewind_settled", {});
        if (!wantsTeam) stop();
      }
      if (event.type === "rewind") {
        const report = reports.get(event.code);
        const rewind = report ? publicRewind(report) : null;
        if (rewind) send("rewind", rewind);
        if (!wantsTeam) stop();
      }
    });
    const entry = { ip, close: () => stop() };
    streams.add(entry);

    function stop() {
      clearInterval(heartbeat);
      clearTimeout(limit);
      if (lingerTimer) clearTimeout(lingerTimer);
      unsubscribe();
      streams.delete(entry);
      if (!raw.writableEnded) raw.end();
    }
    raw.on("close", stop);

    raw.write("retry: 3000\n\n");
    const first = wantsTeam ? reports.latestTeam() : code ? reports.get(code) : null;
    // The team stream follows the report it just showed, so a call that is already running keeps drawing (and its rewind arrives).
    if (wantsTeam && first) current = first.code;
    snapshot(first);
    // A shift that is already over has nothing more to send.
    const opened = !wantsTeam && code ? reports.get(code) : null;
    if (opened && opened.outcome !== null) {
      if (publicView(opened, now(), rewindLingerMs).rewindMayFollow) { lingerTimer = setTimeout(() => stop(), Math.max(0, (opened.endedAt ?? 0) + rewindLingerMs - now())); lingerTimer.unref(); }
      else stop();
    }
  });

  // Open streams would keep `app.close()` waiting.
  app.addHook("preClose", async () => {
    for (const stream of [...streams]) stream.close();
  });
}
