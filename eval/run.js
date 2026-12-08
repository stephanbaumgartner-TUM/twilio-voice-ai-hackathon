// @ts-check
import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runChecks } from "./checks.js";
import { CRITERION_KEYS, THRESHOLD, average, parseScores } from "./rubric.js";

// Scenario evaluation: every scripted caller plays against the characters, and each call is checked and scored.
// Replay mode (the default) uses hand-written replies instead of a model: no network, no cost.
// Live mode needs the model client from src/llm/ (LEG-3) and does not exist yet.

const USAGE = `Usage: npm run eval [-- --replay]

  --replay  Play the hand-written dry-run fixtures in eval/dry-run/ through the real server pipeline (default).
  --live    Let a model play the caller and judge the call. Not built yet.`;

/** @param {number[]} curve */
const curveText = (curve) => curve.join(" > ");

/**
 * @param {object} options
 * @param {string} options.dir Folder of this file as a URL.
 */
async function main({ dir }) {
  const { values } = parseArgs({
    options: { replay: { type: "boolean" }, live: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return console.log(USAGE);
  if (values.live) {
    console.error("Live mode needs the model client from src/llm/ (LEG-3) and is not built yet. Use --replay.");
    process.exit(2);
  }

  // The logs of the server say nothing about the call; keep them out of the report anyway.
  process.env.LOG_LEVEL = "silent";
  const { playFixture } = await import("./replay-call.js");
  // A computed specifier: the callers are written by hand elsewhere, and a missing file should be a clear error.
  /** @type {{ CALLERS: { id: string, name: string, prompt: string }[] }} */
  const { CALLERS } = await import(new URL("callers/index.js", dir).href).catch((error) => {
    throw new Error(`Cannot load eval/callers/index.js: ${error instanceof Error ? error.message : error}`, { cause: error });
  });

  const rows = [];
  const lowReasons = [];
  const problems = [];
  let totalRequests = 0;
  for (const caller of CALLERS) {
    const fixtureUrl = new URL(`dry-run/${caller.id}.json`, dir);
    /** @type {import("./replay-model.js").Fixture} */
    let fixture;
    try {
      fixture = JSON.parse(readFileSync(fixtureUrl, "utf8"));
    } catch (error) {
      problems.push(`${caller.id}: cannot read the fixture: ${error instanceof Error ? error.message : error}`);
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
    const mean = average(scores);
    totalRequests += result.requests.requests;
    for (const error of result.fixtureErrors) problems.push(`${caller.id}: fixture error: ${error}`);
    for (const v of violations) {
      problems.push(`${caller.id}: hard check ${v.check} (${v.speaker}): ${v.problem} "${v.text}"`);
    }
    for (const key of CRITERION_KEYS) {
      if (scores[key].score < 4) lowReasons.push(`- ${caller.id} ${key} = ${scores[key].score}: ${scores[key].reason}`);
    }
    rows.push({ id: caller.id, result, violations, scores, mean });
  }

  const overall = rows.length > 0 ? rows.reduce((sum, row) => sum + row.mean, 0) / rows.length : 0;
  const lines = [];
  lines.push("# Scenario evaluation (replay, hand-scored)", "");
  lines.push(`| caller | outcome | mood curve | turns | hard checks | ${CRITERION_KEYS.join(" | ")} | avg |`);
  lines.push(`|${Array(CRITERION_KEYS.length + 6).fill("---").join("|")}|`);
  for (const { id, result, violations, scores, mean } of rows) {
    lines.push(
      `| ${id} | ${result.outcome} | ${curveText(result.moodCurve)} | ${result.turnsPlayed}/${result.fixtureTurns} | ` +
        `${violations.length === 0 ? "ok" : `${violations.length} failed`} | ` +
        `${CRITERION_KEYS.map((key) => scores[key].score).join(" | ")} | ${mean.toFixed(2)} |`,
    );
  }
  lines.push("", `Overall average: ${overall.toFixed(2)} (threshold ${THRESHOLD.toFixed(1)})`);
  lines.push("", "Model requests per caller (customer + supervisor):");
  for (const { id, result } of rows) {
    lines.push(`- ${id}: ${result.requests.requests} (${result.requests.customer} + ${result.requests.supervisor})`);
  }
  lines.push(`- total: ${totalRequests}`);
  if (lowReasons.length > 0) lines.push("", "Scores below 4:", ...lowReasons);
  if (problems.length > 0) lines.push("", "Problems:", ...problems.map((problem) => `- ${problem}`));

  const report = lines.join("\n");
  console.log(report);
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
