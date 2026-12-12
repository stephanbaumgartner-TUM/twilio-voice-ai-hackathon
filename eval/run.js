// @ts-check
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runChecks } from "./checks.js";
import { annotationLine, dailyLines } from "./quota.js";
import { CRITERION_KEYS, THRESHOLD, average, judgeCall, parseScores } from "./rubric.js";

// Scenario evaluation: every scripted caller plays against the characters, and each call is checked and scored.
// Replay mode (the default) uses hand-written replies instead of a model: no network, no cost.
// Live mode lets a model play the caller against the real characters and a judge model score each call. It uses
// the free tier behind LLM_API_KEY (src/llm/) and never a paid provider.

const USAGE = `Usage: npm run eval [-- --replay | --live] [--customer <n>] [--only <caller id>] [--report <file>]

  --replay         Play the hand-written dry-run fixtures in eval/dry-run/ through the real server pipeline (default).
  --live           A model plays each caller against the real characters; a judge model scores the call.
                   Needs LLM_API_KEY. Model: LLM_MODEL, else the free default of src/settings.js.
                   Judge: EVAL_JUDGE_MODEL, else the same model. Requests are spaced to stay under EVAL_RPM
                   (default 12 a minute) and rate-limit answers are waited out. If the provider only answers
                   429 for EVAL_QUOTA_PATIENCE_MS (default 90 seconds) the run stops: "quota exhausted, not
                   evaluated", exit code 0 (see the comment where it is decided). EVAL_REQUESTS_TODAY, set by
                   the workflow, is the count of earlier runs today for the daily line of the report.
  --customer <n>   The customer the callers talk to: dana (default), walter or june. Each plays her or his own
                   built-in case. Replay mode reads eval/dry-run/ for dana and eval/dry-run/<n>/ for the others,
                   and plays only the callers that have a fixture there.
  --only <id>      Only this caller.
  --report <file>  Also write the Markdown report to this file. It holds scores and reasons, never a transcript.`;

/** @param {number[]} curve */
const curveText = (curve) => curve.join(" > ") || "none";

/** @param {{ round: number, firstChange: number, secondChange: number | null, verdict: string }} rewind */
const rewindLine = ({ round, firstChange, secondChange, verdict }) =>
  `rewind of round ${round}: first change ${firstChange}, second change ${secondChange ?? "none"}, verdict ${verdict}`;

/** @param {number[]} values @param {number} p */
function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1] ?? null;
}

/**
 * @typedef {object} Row
 * @property {string} id
 * @property {string} outcome
 * @property {number[]} moodCurve
 * @property {string} turns
 * @property {import("./checks.js").Violation[]} violations
 * @property {import("./rubric.js").Scores} scores
 * @property {number} mean
 * @property {string} requests
 * @property {string | null} rewind One line about the replay of the worst moment, or null.
 */

/**
 * @param {object} options
 * @param {string} options.dir Folder of this file as a URL.
 */
async function main({ dir }) {
  const { values } = parseArgs({
    options: {
      replay: { type: "boolean" },
      live: { type: "boolean" },
      only: { type: "string" },
      customer: { type: "string", default: "dana" },
      report: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(USAGE);
  if (values.live && values.replay) throw new Error(`Choose --replay or --live.\n${USAGE}`);
  const live = Boolean(values.live);

  // The logs of the server say nothing about the call (src/log.js allows no spoken text). Live runs keep the
  // error lines, so a failed model request shows up with its status; replay runs need none.
  process.env.LOG_LEVEL = live ? "error" : "silent";
  // A computed specifier: the callers are written by hand elsewhere, and a missing file should be a clear error.
  /** @type {{ CALLERS: { id: string, name: string, prompt: string }[], callersFor: (scenario?: string) => { id: string, name: string, prompt: string }[] }} */
  const { CALLERS, callersFor } = await import(new URL("callers/index.js", dir).href).catch((error) => {
    throw new Error(`Cannot load eval/callers/index.js: ${error instanceof Error ? error.message : error}`, { cause: error });
  });
  const customerName = values.customer ?? "dana";
  // The character files read no configuration, so importing them here does not settle src/config.js before .env is loaded.
  const CUSTOMERS = {
    dana: await import("../src/characters/customer-dana.js"),
    walter: await import("../src/characters/customer-walter.js"),
    june: await import("../src/characters/customer-june.js"),
  };
  if (!Object.hasOwn(CUSTOMERS, customerName)) throw new Error(`No customer ${customerName}. Choose one of: ${Object.keys(CUSTOMERS).join(", ")}.\n${USAGE}`);
  const character = CUSTOMERS[/** @type {keyof typeof CUSTOMERS} */ (customerName)];
  const firstCustomer = customerName === "dana";
  // Customer one keeps the callers as they were; another customer gets the same callers with the offers of her or his case.
  const scripted = firstCustomer ? CALLERS : callersFor(character.SCENARIO.id);
  /** Replay fixtures of this customer. */
  const fixtureDir = firstCustomer ? new URL("dry-run/", dir) : new URL(`dry-run/${customerName}/`, dir);
  const callers = scripted
    .filter((caller) => !values.only || caller.id === values.only)
    // Customer one has a fixture for every caller (a missing one is a problem below); the others only for some.
    .filter((caller) => live || firstCustomer || existsSync(new URL(`${caller.id}.json`, fixtureDir)));
  if (callers.length === 0) throw new Error(values.only ? `No caller with the id ${values.only} for ${customerName}.` : `No replay fixtures for ${customerName}.`);

  /** @type {Row[]} */
  const rows = [];
  const lowReasons = [];
  const problems = [];
  /** @type {string[]} */
  const header = [];
  /** Lines after the per-caller request counts. @type {string[]} */
  let footer;
  /** Set in live mode: whether the provider's quota ran out, and how many requests this run sent. */
  let quotaExhausted = false;
  let requestsSent = 0;
  let liveModel = "";

  if (live) {
    await import("dotenv/config");
    if (!process.env.LLM_API_KEY) throw new Error("Live mode needs LLM_API_KEY (the free tier). Replay mode needs none.");
    if (process.env.LLM_PROVIDER && process.env.LLM_PROVIDER !== "openai-compatible") {
      throw new Error("Live mode runs on the free OpenAI-compatible provider only. Unset LLM_PROVIDER.");
    }
    const { config } = await import("../src/config.js");
    const { createLlmClient } = await import("../src/llm/index.js");
    const { rateLimited } = await import("./rate-limited.js");
    const rpm = Number(process.env.EVAL_RPM) > 0 ? Number(process.env.EVAL_RPM) : 12;
    let tag = "caller";
    /** @type {Record<string, number[]>} */
    const firstToken = {};
    const { client, requests, quota } = rateLimited(createLlmClient(config.llm), {
      minIntervalMs: Math.ceil(60_000 / rpm),
      retryBudgetMs: 180_000,
      quotaPatienceMs: process.env.EVAL_QUOTA_PATIENCE_MS ? Number(process.env.EVAL_QUOTA_PATIENCE_MS) : 90_000,
      baseWaitMs: Number(process.env.EVAL_RETRY_BASE_MS) > 0 ? Number(process.env.EVAL_RETRY_BASE_MS) : undefined,
      onTiming: ({ firstTokenMs }) => {
        if (firstTokenMs !== null) (firstToken[tag] ??= []).push(firstTokenMs);
      },
    });
    const model = config.llm.model;
    const judgeModel = process.env.EVAL_JUDGE_MODEL || model;
    const { playLiveCall } = await import("./live-call.js");

    for (const caller of callers) {
      /** @type {Awaited<ReturnType<typeof playLiveCall>>} */
      let result;
      try {
        result = await playLiveCall({
          caller,
          client,
          model,
          setTag: (next) => (tag = next),
          ...(!firstCustomer && { scenario: character.SCENARIO }),
        });
      } catch (error) {
        // An empty quota ends the whole run, not only this call: nothing after it could be answered.
        if (quota.exhausted) break;
        // One broken call must not cost the rest of the run. The message is ours or a status, never call text.
        problems.push(`${caller.id}: the call failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`);
        continue;
      }
      const violations = runChecks(result.utterances);
      /** @type {import("./rubric.js").Scores | null} */
      let scores = null;
      tag = "judge";
      for (let attempt = 0; attempt < 2 && !scores; attempt++) {
        try {
          scores = await judgeCall({
            client,
            model: judgeModel,
            transcript: result.utterances,
            shift: { outcome: result.outcome, moodCurve: result.moodCurve, ...(result.rewind && { rewind: result.rewind }) },
            customer: customerName,
          });
        } catch {
          if (quota.exhausted) break;
          // A parse error can contain the start of the judge's answer, so it is not repeated here.
          if (attempt === 1) problems.push(`${caller.id}: the judge gave no valid scores.`);
        }
      }
      if (quota.exhausted) break;
      for (const problem of result.problems) problems.push(`${caller.id}: ${problem}`);
      // Live text is model output from a test call: name the check, never quote what was said.
      for (const v of violations) problems.push(`${caller.id}: hard check ${v.check} (${v.speaker}): ${v.problem}`);
      if (!scores) continue;
      for (const key of CRITERION_KEYS) {
        // The reasons are published (job summary, PR comment): quoted words are dropped in case the judge quoted.
        const reason = scores[key].reason.replace(/["\u201c\u201d][^"\u201c\u201d]*["\u201c\u201d]/g, "(quote removed)");
        if (scores[key].score < 4) lowReasons.push(`- ${caller.id} ${key} = ${scores[key].score}: ${reason}`);
      }
      const { customer, supervisor, caller: callerRequests } = result.requests;
      rows.push({
        id: caller.id,
        outcome: result.outcome,
        moodCurve: result.moodCurve,
        turns: String(result.turnsPlayed),
        violations,
        scores,
        mean: average(scores),
        requests: `${customer + supervisor + callerRequests + 1} (${customer} customer, ${supervisor} supervisor, ${callerRequests} caller, 1 judge)`,
        rewind: result.rewind ? rewindLine(result.rewind) : null,
      });
    }
    quotaExhausted = quota.exhausted;
    liveModel = model;
    requestsSent = requests.count;
    header.push(`# Scenario evaluation (live, ${model}, judge ${judgeModel}${firstCustomer ? "" : `, customer ${character.NAME}`})`, "");
    const characters = [...(firstToken.customer ?? []), ...(firstToken.supervisor ?? [])];
    footer = [
      "",
      "Time to first token of the character model, measured from sending the request (spacing and rate-limit waits",
      "excluded, network from the runner included):",
      `- customer: p50 ${percentile(firstToken.customer ?? [], 50) ?? "-"} ms, p95 ${percentile(firstToken.customer ?? [], 95) ?? "-"} ms over ${(firstToken.customer ?? []).length} replies`,
      `- all character replies: p50 ${percentile(characters, 50) ?? "-"} ms, p95 ${percentile(characters, 95) ?? "-"} ms over ${characters.length} replies`,
      "",
      `Model requests in this run: ${requests.count} sent, ${requests.retries} of them retries after a rate-limit or overload answer.`,
      "The free tier allows 15 a minute and 500 a day for the whole project (LEG-3).",
    ];
  } else {
    const { playFixture } = await import("./replay-call.js");
    let total = 0;
    for (const caller of callers) {
      const fixtureUrl = new URL(`${caller.id}.json`, fixtureDir);
      /** @type {import("./replay-model.js").Fixture} */
      let fixture;
      try {
        fixture = JSON.parse(readFileSync(fixtureUrl, "utf8"));
      } catch (error) {
        problems.push(`${caller.id}: cannot read the fixture: ${error instanceof Error ? error.message : error}`);
        continue;
      }
      if ((fixture.customer ?? "dana") !== customerName) {
        problems.push(`${caller.id}: the fixture is for the customer ${fixture.customer ?? "dana"}, not ${customerName}.`);
        continue;
      }
      const result = await playFixture(fixture);
      const violations = runChecks(result.utterances);
      /** @type {import("./rubric.js").Scores} */
      let scores;
      try {
        scores = parseScores(JSON.stringify(fixture.scores ?? null));
      } catch (error) {
        problems.push(`${caller.id}: invalid scores: ${error instanceof Error ? error.message : error}`);
        continue;
      }
      total += result.requests.requests;
      for (const error of result.fixtureErrors) problems.push(`${caller.id}: fixture error: ${error}`);
      // Fixtures are invented text in this repository, so quoting them is fine.
      for (const v of violations) problems.push(`${caller.id}: hard check ${v.check} (${v.speaker}): ${v.problem} "${v.text}"`);
      for (const key of CRITERION_KEYS) {
        if (scores[key].score < 4) lowReasons.push(`- ${caller.id} ${key} = ${scores[key].score}: ${scores[key].reason}`);
      }
      rows.push({
        id: caller.id,
        outcome: result.outcome,
        moodCurve: result.moodCurve,
        turns: `${result.turnsPlayed}/${result.fixtureTurns}`,
        violations,
        scores,
        mean: average(scores),
        requests: `${result.requests.requests} (${result.requests.customer} customer + ${result.requests.supervisor} supervisor)`,
        rewind: result.rewind ? rewindLine(result.rewind) : null,
      });
    }
    header.push(`# Scenario evaluation (replay, hand-scored${firstCustomer ? "" : `, customer ${character.NAME}`})`, "");
    footer = ["", `Model requests a live run of the characters would make: ${total}.`];
  }

  // Daily counter: only live runs spend the quota. `EVAL_REQUESTS_TODAY` is what the runs before this one sent.
  const today = process.env.EVAL_REQUESTS_TODAY;
  const daily = live
    ? dailyLines({
        before: today !== undefined && /^\d+$/.test(today) ? Number(today) : null,
        thisRun: requestsSent,
        limit: Number(process.env.EVAL_DAILY_LIMIT) > 0 ? Number(process.env.EVAL_DAILY_LIMIT) : undefined,
      })
    : { lines: [], warn: false };
  if (live && process.env.GITHUB_ACTIONS) console.log(annotationLine(requestsSent));
  if (daily.warn && process.env.GITHUB_ACTIONS) console.log(`::warning title=Daily quota::${daily.lines.at(-1)}`);

  if (quotaExhausted) {
    // Quota exhausted ends neutral (exit code 0), not red. The model provider refused every request, so no
    // statement about the characters, good or bad, can be made. A red check would block merges for a reason that
    // no commit can fix and that disappears at midnight Pacific time, and people would learn to re-run or
    // ignore red evaluations. The other side of the choice is a false green; it is covered because the report and
    // the PR comment say "not evaluated" in the first line, a notice appears on the run, and the replay evaluation
    // in `npm test` (hard checks and mood engine on every push) stays the gate that blocks a merge. A normal
    // failure of the characters still exits with 1.
    const lines = [
      `# Scenario evaluation (live, ${liveModel})`,
      "",
      "**Result: quota exhausted, not evaluated.**",
      "",
      "The model provider answered nothing but 429 (rate limit) for so long that it is the daily quota and not the per-minute limit, so this run stopped early. " +
        "This says nothing about the characters. The daily quota resets at midnight Pacific time; re-run the evaluation after that " +
        "(Actions, Scenario evaluation, Run workflow, or re-apply the label `eval`).",
      "",
      `Model requests in this run: ${requestsSent}.`,
      ...daily.lines,
    ];
    const text = lines.join("\n");
    console.log(text);
    if (values.report) writeFileSync(values.report, `${text}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    if (process.env.GITHUB_ACTIONS) console.log("::notice title=Evaluation skipped::Quota exhausted, not evaluated.");
    process.exitCode = 0;
    return;
  }

  const overall = rows.length > 0 ? rows.reduce((sum, row) => sum + row.mean, 0) / rows.length : 0;
  const lines = [...header];
  lines.push(`| caller | outcome | mood curve | turns | hard checks | ${CRITERION_KEYS.join(" | ")} | avg |`);
  lines.push(`|${Array(CRITERION_KEYS.length + 6).fill("---").join("|")}|`);
  for (const { id, outcome, moodCurve, turns, violations, scores, mean } of rows) {
    lines.push(
      `| ${id} | ${outcome} | ${curveText(moodCurve)} | ${turns} | ` +
        `${violations.length === 0 ? "ok" : `${violations.length} failed`} | ` +
        `${CRITERION_KEYS.map((key) => scores[key].score).join(" | ")} | ${mean.toFixed(2)} |`,
    );
  }
  lines.push("", `Overall average: ${overall.toFixed(2)} (threshold ${THRESHOLD.toFixed(1)})`);
  lines.push("", "Model requests per caller:");
  for (const { id, requests, rewind } of rows) lines.push(`- ${id}: ${requests}${rewind ? `; ${rewind}` : ""}`);
  lines.push(...footer, ...daily.lines);
  if (lowReasons.length > 0) lines.push("", "Scores below 4:", ...lowReasons);
  if (problems.length > 0) lines.push("", "Problems:", ...problems.map((problem) => `- ${problem}`));

  const report = lines.join("\n");
  console.log(report);
  if (values.report) writeFileSync(values.report, `${report}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

  const failed = problems.length > 0 || rows.length === 0 || overall < THRESHOLD;
  if (failed) console.error(`Evaluation failed: ${problems.length} problem(s), overall average ${overall.toFixed(2)}.`);
  process.exitCode = failed ? 1 : 0;
}

try {
  await main({ dir: new URL(".", import.meta.url).href });
  // The in-process servers are closed; exit explicitly so a lingering socket cannot hang the run.
  process.exit();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
