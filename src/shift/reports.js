// @ts-check
import { randomInt } from "node:crypto";
import { GOOD_SIGNALS } from "../call/signals.js";
import { phraseFor, tipFor, outcomeText, rewindVerdictText } from "./text.js";

/** @param {string} name */
const isCalming = (name) => GOOD_SIGNALS.includes(/** @type {any} */ (name));

// The shift reports: one per call, found by a four-digit shift code. In memory only, so every restart
// forgets them (documented in docs/architecture.md). A report holds the mood after each round, the signal
// names that counted and the outcome. It never holds a word of the call, a phone number or a caller key:
// the one thing it remembers about the caller is whether the number is one of the team's own.

/** Reports are forgotten this long after the call started. */
export const REPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** After the debrief a live stream waits this long for the rewind (offer, replay and comparison take about a minute). */
export const REWIND_LINGER_MS = 90_000;
/** At most this many reports are kept; the oldest go first, so memory stays bounded however many calls come. */
export const MAX_REPORTS = 500;

/**
 * One round of the live curve.
 *
 * @typedef {object} ReportRound
 * @property {number} round 1-based.
 * @property {number} mood The customer's mood after this round.
 * @property {number} change
 * @property {string[]} signals Signal names that counted.
 */

/**
 * @typedef {object} Report
 * @property {string} code
 * @property {number} createdAt
 * @property {boolean} team The call came from one of the team's own numbers (video mode of `/live`).
 * @property {number} startMood
 * @property {ReportRound[]} rounds
 * @property {string | null} outcome Null while the call goes on.
 * @property {import("../call/debrief.js").Evaluation | null} evaluation Set when the debrief started.
 * @property {import("../call/rewind.js").RewindResult | null} rewind Set when the caller replayed the worst moment (numbers and a verdict name only).
 * @property {number | null} endedAt When the outcome was set (the debrief started or the call ended another way).
 * @property {boolean} rewindSettled True once it is known that no rewind will follow (no offer, declined, timed out, call over).
 */

/**
 * @typedef {{ type: "start" | "round" | "end" | "rewind" | "rewind_settled", code: string, team: boolean, round?: ReportRound, outcome?: string, rewind?: import("../call/rewind.js").RewindResult }} ReportEvent
 */

/**
 * Whether the rewind may still come: the debrief started, its worst round could be replayed (the offer needs a worst round that
 * is no silence), nothing has said that no rewind will follow (`rewindSettled`) and the lingering time (an upper bound) has not passed. A guess; the live page only uses it to keep listening a little longer.
 *
 * @param {Report} report
 * @param {number} now
 * @param {number} [lingerMs]
 */
export function rewindMayFollow(report, now, lingerMs = REWIND_LINGER_MS) {
  const worst = report.evaluation?.worstRound;
  return Boolean(worst && !worst.silence && report.rewind === null && !report.rewindSettled && report.endedAt !== null && now < report.endedAt + lingerMs);
}

/**
 * The rewind as a page or the stream shows it. Numbers and verdict names only (the sentence comes from our fixed table).
 * `secondMood` is where the replayed answer would have left the customer: the mood before the worst round plus the second change.
 *
 * @param {Report} report
 */
export function publicRewind(report) {
  const rewind = report.rewind;
  if (!rewind) return null;
  const before = rewind.round >= 2 ? report.rounds[rewind.round - 2]?.mood : report.startMood;
  const secondMood = rewind.secondChange === null || before === undefined ? null : Math.min(10, Math.max(0, before + rewind.secondChange));
  return {
    round: rewind.round,
    firstChange: rewind.firstChange,
    secondChange: rewind.secondChange,
    secondMood,
    verdict: rewind.verdict,
    verdictText: rewindVerdictText(rewind.verdict),
  };
}

/**
 * What a page or the live stream may show. Names and numbers only.
 *
 * @param {Report} report
 * @param {number} [now] For `rewindMayFollow`; without it the answer is false.
 * @param {number} [lingerMs]
 */
export function publicView(report, now = Number.POSITIVE_INFINITY, lingerMs = REWIND_LINGER_MS) {
  return {
    startMood: report.startMood,
    finished: report.outcome !== null,
    outcome: report.outcome,
    outcomeText: report.outcome === null ? null : outcomeText(report.outcome),
    rounds: report.rounds.map(publicRound),
    tip: report.evaluation ? tipFor(report.evaluation) : null,
    rewind: publicRewind(report),
    rewindMayFollow: rewindMayFollow(report, now, lingerMs),
  };
}

/** @param {ReportRound} round */
export function publicRound(round) {
  return {
    round: round.round,
    mood: round.mood,
    change: round.change,
    techniques: round.signals.map((name) => ({ text: phraseFor(name), good: isCalming(name) })),
  };
}

/**
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.maxReports]
 * @param {() => string} [options.newCode] Four digits. Tests inject fixed ones.
 */
export function createShiftReports({
  now = Date.now,
  ttlMs = REPORT_TTL_MS,
  maxReports = MAX_REPORTS,
  newCode = () => String(randomInt(0, 10_000)).padStart(4, "0"),
} = {}) {
  /** Insertion order is age order. @type {Map<string, Report>} */
  const reports = new Map();
  /** @type {Set<(event: ReportEvent) => void>} */
  const listeners = new Set();

  /** @param {ReportEvent} event */
  const emit = (event) => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A broken stream must not break the call that fed it.
      }
    }
  };

  const purge = () => {
    const limit = now() - ttlMs;
    for (const [code, report] of reports) {
      if (report.createdAt > limit) break;
      reports.delete(code);
    }
  };

  /** @param {string} code */
  const get = (code) => {
    purge();
    return reports.get(code) ?? null;
  };

  return {
    /**
     * A new shift: picks a free code and starts its report.
     *
     * @param {{ team?: boolean, startMood?: number }} [options]
     * @returns {{ code: string, round: (round: ReportRound) => void, evaluated: (evaluation: import("../call/debrief.js").Evaluation) => void, rewind: (result: import("../call/rewind.js").RewindResult) => void, close: (outcome: string) => void, rewindSettled: (reason?: string) => void }}
     */
    start({ team = false, startMood = 0 } = {}) {
      purge();
      while (reports.size >= maxReports) {
        const oldest = reports.keys().next().value;
        if (oldest === undefined) break;
        reports.delete(oldest);
      }
      let code = newCode();
      // The cap keeps the store far below the 10 000 possible codes, so this ends quickly.
      for (let tries = 0; reports.has(code) && tries < 10_000; tries++) code = newCode();
      /** @type {Report} */
      const report = { code, createdAt: now(), team, startMood, rounds: [], outcome: null, evaluation: null, rewind: null, endedAt: null, rewindSettled: false };
      reports.set(code, report);
      emit({ type: "start", code, team });
      return {
        code,
        round(round) {
          if (report.outcome !== null) return;
          report.rounds.push(round);
          emit({ type: "round", code, team, round });
        },
        evaluated(evaluation) {
          report.evaluation = evaluation;
          this.close(evaluation.outcome);
        },
        rewind(result) {
          report.rewind = { round: result.round, firstChange: result.firstChange, secondChange: result.secondChange, verdict: result.verdict };
          emit({ type: "rewind", code, team, rewind: report.rewind });
        },
        /** No rewind will follow: the offer was not made, was declined or timed out, or the call is over. Safe to call twice. */
        rewindSettled() {
          if (report.rewindSettled || report.rewind !== null) return;
          report.rewindSettled = true;
          emit({ type: "rewind_settled", code, team });
        },
        close(outcome) {
          // A call that is over (the socket closed) after its outcome was set cannot get a rewind any more.
          if (report.outcome !== null) {
            if (report.endedAt !== null) this.rewindSettled();
            return;
          }
          report.outcome = outcome;
          report.endedAt = now();
          emit({ type: "end", code, team, outcome });
        },
      };
    },
    get,
    /** The most recent report of a call from a team number, or null. */
    latestTeam() {
      purge();
      /** @type {Report | null} */
      let latest = null;
      for (const report of reports.values()) if (report.team) latest = report;
      return latest;
    },
    /** @param {(event: ReportEvent) => void} listener @returns {() => void} */
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get size() {
      purge();
      return reports.size;
    },
  };
}

/** @typedef {ReturnType<typeof createShiftReports>} ShiftReports */
/** @typedef {ReturnType<ShiftReports["start"]>} ShiftTracker */
