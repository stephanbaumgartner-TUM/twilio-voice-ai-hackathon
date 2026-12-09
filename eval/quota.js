// @ts-check

// The daily request counter of the live evaluation.
//
// The free model key has one daily quota for the whole project, and the deployed service draws on it as well
// (docs/runbook.md, section 4). Every live run prints one annotation `eval-requests=<n>` when it ends. Annotations
// of a finished job can be read with the workflow's own token (`actions: read`, `checks: read`), so the next run
// can add up what the runs of today have sent without an artifact, a third-party action or a second token.
// The count only covers runs that reached their last step: a cancelled run is not counted, so the number is a
// lower bound, and requests of the service itself are not in it at all.

/** Requests a day the free tier allows for the whole project (LEG-3, docs/runbook.md section 4). */
export const DEFAULT_DAILY_LIMIT = 500;
/** Share of the daily limit from which the report warns. */
export const WARN_SHARE = 0.6;
/** The provider resets the daily quota at midnight Pacific time. */
export const QUOTA_TIME_ZONE = "America/Los_Angeles";

const ANNOTATION = /^eval-requests=(\d+)$/;

/** @param {number} count */
export const annotationLine = (count) => `::notice title=Evaluation requests::eval-requests=${count}`;

/**
 * Start of the quota day that `now` belongs to, as an instant.
 * @param {Date} now
 */
export function quotaDayStart(now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: QUOTA_TIME_ZONE,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(now)
      .map((part) => [part.type, Number(part.value)]),
  );
  const sinceMidnightMs = ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000;
  // Whole seconds are enough; a clock change inside the day only moves this by the hour of the change.
  return new Date(Math.floor(now.getTime() / 1000) * 1000 - sinceMidnightMs);
}

/**
 * Sum the counts in annotation messages. Anything that is not exactly `eval-requests=<n>` is ignored.
 * @param {string[]} messages
 */
export function sumRequests(messages) {
  let total = 0;
  for (const message of messages) {
    const match = ANNOTATION.exec(message.trim());
    if (match) total += Number(match[1]);
  }
  return total;
}

/**
 * The report lines about the daily quota.
 * @param {object} options
 * @param {number | null} options.before Requests the evaluation sent earlier today, or null when unknown.
 * @param {number} options.thisRun Requests of this run.
 * @param {number} [options.limit]
 * @returns {{ lines: string[], warn: boolean }}
 */
export function dailyLines({ before, thisRun, limit = DEFAULT_DAILY_LIMIT }) {
  if (before === null) {
    return {
      lines: [
        `Evaluation requests today: unknown (the earlier runs could not be read); this run sent ${thisRun}. The daily limit is ${limit}.`,
      ],
      warn: false,
    };
  }
  const total = before + thisRun;
  const percent = Math.round((total / limit) * 100);
  const warn = total >= limit * WARN_SHARE;
  const lines = [
    `Evaluation requests today (Pacific time): ${total} of ${limit} (${percent} percent): ${before} before this run, ${thisRun} in it. ` +
      "Runs that were cancelled are not counted, and neither are the calls the deployed service makes.",
  ];
  if (warn) {
    lines.push(
      `Warning: the evaluation alone has used ${percent} percent of today's quota, which the deployed service shares. ` +
        "Do not start another live run today unless it is needed.",
    );
  }
  return { lines, warn };
}

/**
 * Add up today's evaluation requests through the GitHub API.
 * @param {object} options
 * @param {string} options.repository `owner/name`
 * @param {string} options.token
 * @param {string} options.workflowFile
 * @param {number} options.currentRunId Not counted: it is the run that asks.
 * @param {Date} [options.now]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.apiUrl]
 */
export async function requestsToday({ repository, token, workflowFile, currentRunId, now = new Date(), fetchImpl = fetch, apiUrl = "https://api.github.com" }) {
  /** @param {string} path */
  const get = async (path) => {
    const response = await fetchImpl(`${apiUrl}/repos/${repository}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.split("?")[0]}`);
    return /** @type {any} */ (await response.json());
  };
  const since = quotaDayStart(now).toISOString();
  const runs = await get(`actions/workflows/${workflowFile}/runs?created=%3E%3D${encodeURIComponent(since)}&per_page=100`);
  /** @type {string[]} */
  const messages = [];
  for (const run of runs.workflow_runs ?? []) {
    if (run.id === currentRunId) continue;
    const jobs = await get(`actions/runs/${run.id}/jobs?per_page=100`);
    for (const job of jobs.jobs ?? []) {
      const annotations = await get(`check-runs/${job.id}/annotations?per_page=100`);
      for (const annotation of annotations) messages.push(String(annotation.message ?? ""));
    }
  }
  return sumRequests(messages);
}

// `node eval/quota.js` (run by the workflow before the evaluation) appends `EVAL_REQUESTS_TODAY=<n>` to $GITHUB_ENV.
// It never fails the run: without a number the report says "unknown".
if (import.meta.url === new URL(process.argv[1] ?? "", "file://").href) {
  const { appendFileSync } = await import("node:fs");
  try {
    const count = await requestsToday({
      repository: process.env.GITHUB_REPOSITORY ?? "",
      token: process.env.GITHUB_TOKEN ?? "",
      workflowFile: "eval.yml",
      currentRunId: Number(process.env.GITHUB_RUN_ID),
    });
    console.log(`Evaluation requests sent earlier today: ${count}`);
    if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `EVAL_REQUESTS_TODAY=${count}\n`);
  } catch (error) {
    console.log(`Could not read today's count: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}
