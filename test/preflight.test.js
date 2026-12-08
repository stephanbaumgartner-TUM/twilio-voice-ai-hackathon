// @ts-check
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LIMIT_BOUNDS, formatResult, productionBaseUrl, runPreflight } from "../scripts/preflight-submission.js";
import { buildApp } from "../src/app.js";
import { createLimits } from "../src/limits.js";
import { resolveSignatureSettings } from "../src/security/twilio-signature.js";
import { loadConfig } from "../src/settings.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

const TOKEN = "preflight-test-token-9f3a1c77";
const OTHER_SECRET = "preflight-test-model-key-5d2b";

/**
 * Starts the real app on a local port.
 *
 * @param {import("node:test").TestContext} t
 * @param {{ mode: string, wsMode?: string }} signature
 */
async function startServer(t, { mode, wsMode = "" }) {
  const lines = captureLogs(t);
  const { client } = fakeClaude([{ deltas: ["Hello."] }]);
  // The defaults, whatever a developer's own .env says.
  const limits = createLimits({ limits: loadConfig({}).limits, teamNumbers: [] });
  // The host is only known once the port is bound, and the signature settings need it.
  const server = buildApp({
    client,
    limits,
    signature: resolveSignatureSettings({ mode, wsMode, authToken: TOKEN, mismatchLogIntervalMs: 0 }),
  });
  t.after(() => server.close());
  const baseUrl = await server.listen({ port: 0, host: "127.0.0.1" });
  const host = new URL(baseUrl).host;
  return { baseUrl, host, lines, limits };
}

/** The environment of a correctly set up production service, for one host. @param {string} host @param {Record<string, string>} [extra] */
const productionEnv = (host, extra = {}) => ({
  LLM_API_KEY: OTHER_SECRET,
  TWILIO_AUTH_TOKEN: TOKEN,
  CALLER_HASH_SECRET: "caller-hash-secret-for-tests",
  PUBLIC_HOST: host,
  TWILIO_SIGNATURE_MODE: "enforce",
  ...extra,
});

/** @param {Awaited<ReturnType<typeof runPreflight>>} results */
const byName = (results) => Object.fromEntries(results.map((check) => [check.name, check]));

test("an enforcing server passes every check", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "enforce" });
  const results = await runPreflight(baseUrl, productionEnv(host), { timeoutMs: 5000 });
  assert.deepEqual(
    results.map((check) => check.status),
    results.map(() => "PASS"),
    results.map((check) => `${check.status} ${check.name}: ${check.detail}`).join("\n"),
  );
  assert.equal(results.length, 7);
});

test("a server in report mode fails the enforce check, with a hint", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "report" });
  const checks = byName(await runPreflight(baseUrl, productionEnv(host), { timeoutMs: 5000 }));
  const unsigned = checks["unsigned /twiml is refused"];
  assert.equal(unsigned?.status, "FAIL");
  assert.match(unsigned?.detail ?? "", /TWILIO_SIGNATURE_MODE=enforce/);
  // The signed request still works in report mode, and the health check does not depend on the mode.
  assert.equal(checks.health?.status, "PASS");
  assert.equal(checks["signed /twiml gives ConversationRelay"]?.status, "PASS");
});

test("a local environment that is not in enforce fails the signature mode, and /ws is reported", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "enforce" });
  const checks = byName(await runPreflight(baseUrl, productionEnv(host, { TWILIO_SIGNATURE_MODE: "report" }), { timeoutMs: 5000 }));
  assert.equal(checks["signature mode"]?.status, "FAIL");
  const passing = byName(await runPreflight(baseUrl, productionEnv(host, { TWILIO_SIGNATURE_WS_MODE: "report" }), { timeoutMs: 5000 }));
  assert.equal(passing["signature mode"]?.status, "PASS");
  assert.match(passing["signature mode"]?.detail ?? "", /\/twiml enforce, \/ws report/);
});

test("a missing variable fails and names the variable, not any value", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "enforce" });
  const env = productionEnv(host);
  // @ts-expect-error The property is optional in the object the test passes on.
  delete env.CALLER_HASH_SECRET;
  const results = await runPreflight(baseUrl, env, { timeoutMs: 5000 });
  const variables = byName(results)["required variables"];
  assert.equal(variables?.status, "FAIL");
  assert.match(variables?.detail ?? "", /CALLER_HASH_SECRET/);
  for (const check of results) {
    const line = formatResult(check, env);
    for (const secret of [TOKEN, OTHER_SECRET, "caller-hash-secret-for-tests"]) assert.ok(!line.includes(secret), `${line} contains a value`);
  }
  // The model key is another name for another provider.
  const anthropic = byName(await runPreflight(baseUrl, productionEnv(host, { LLM_PROVIDER: "anthropic" }), { timeoutMs: 5000 }));
  assert.match(anthropic["required variables"]?.detail ?? "", /ANTHROPIC_API_KEY/);
});

test("without the auth token the signed check is skipped with a hint", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "enforce" });
  const env = productionEnv(host);
  // @ts-expect-error The property is optional in the object the test passes on.
  delete env.TWILIO_AUTH_TOKEN;
  const checks = byName(await runPreflight(baseUrl, env, { timeoutMs: 5000 }));
  assert.equal(checks["signed /twiml gives ConversationRelay"]?.status, "SKIP");
  assert.match(checks["signed /twiml gives ConversationRelay"]?.detail ?? "", /railway run/);
});

test("the output never contains the auth token or the model key, not even from an error", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "enforce" });
  const env = productionEnv(host);
  /** @type {string[]} */
  const printed = [];
  for (const [address, variables] of /** @type {const} */ ([
    [baseUrl, env],
    ["http://127.0.0.1:1", env],
    [baseUrl, { ...env, TWILIO_SIGNATURE_MODE: "report" }],
    [baseUrl, { ...env, MAX_CALL_SECONDS: TOKEN }],
    [baseUrl, { ...env, LLM_REQUEST_OPTIONS: `{"bad":${TOKEN}` }],
  ])) {
    for (const check of await runPreflight(address, variables, { timeoutMs: 1500 })) printed.push(formatResult(check, variables));
  }
  assert.ok(printed.length >= 35);
  for (const line of printed) {
    assert.ok(!line.includes(TOKEN), "the auth token is in the output");
    assert.ok(!line.includes(OTHER_SECRET), "the model key is in the output");
  }
  // A secret that gets into a detail anyway is blanked by the formatter.
  assert.equal(formatResult({ name: "x", status: "FAIL", detail: `boom ${TOKEN}` }, env), "FAIL  x: boom ***");
});

test("an error that carries a secret does not put it into a result, before any formatting", async () => {
  const env = productionEnv("voice.example.com");
  for (const secret of [TOKEN, OTHER_SECRET]) {
    /** @type {typeof fetch} */
    const failing = async () => {
      throw Object.assign(new Error(`cannot reach ${secret}`), { cause: Object.assign(new Error(secret), { code: secret }) });
    };
    const results = await runPreflight("https://voice.example.com", env, { fetch: failing, timeoutMs: 1000 });
    assert.equal(results.filter((check) => check.status === "FAIL").length >= 3, true);
    for (const check of results) assert.ok(!check.detail.includes(secret), `${check.name} carries a value`);
  }
  // A code that does not look like an error code is not printed at all, even when it is no known secret.
  /** @type {typeof fetch} */
  const odd = async () => {
    throw Object.assign(new Error("x"), { code: "not a code: 12345 67890" });
  };
  const checks = byName(await runPreflight("https://voice.example.com", env, { fetch: odd, timeoutMs: 1000 }));
  assert.equal(checks["unsigned /twiml is refused"]?.detail, "request failed (error)");
});

test("a signed request is admitted: it holds one slot and no limit is hit", async (t) => {
  const { baseUrl, host, lines, limits } = await startServer(t, { mode: "enforce" });
  await runPreflight(baseUrl, productionEnv(host), { timeoutMs: 5000 });
  // The unsigned request was refused before the limits; the signed one holds one slot until its orphan timer runs out.
  assert.equal(limits.running, 1);
  assert.equal(parseLogs(lines).filter((line) => line.event === "limit_hit").length, 0);
});

test("limits: defaults pass, an off or silly value fails and the numbers are printed", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "enforce" });
  const defaults = byName(await runPreflight(baseUrl, productionEnv(host), { timeoutMs: 5000 })).limits;
  assert.equal(defaults?.status, "PASS");
  assert.match(defaults?.detail ?? "", /MAX_CALL_SECONDS=240.*TOTAL_CALL_MINUTES_BUDGET=200/);
  for (const [variable, value] of [
    ["TOTAL_CALL_MINUTES_BUDGET", "0"],
    ["MAX_CALL_SECONDS", "36000"],
    ["MAX_CONCURRENT_CALLS", "50"],
  ]) {
    const checks = byName(await runPreflight(baseUrl, productionEnv(host, { [String(variable)]: String(value) }), { timeoutMs: 5000 }));
    assert.equal(checks.limits?.status, "FAIL", `${variable}=${value}`);
    assert.match(checks.limits?.detail ?? "", new RegExp(String(variable)));
  }
  // A setting that cannot load fails with its message, which names the variable.
  const broken = byName(await runPreflight(baseUrl, productionEnv(host, { LLM_FALLBACK_API_KEY: "x" }), { timeoutMs: 5000 })).limits;
  assert.equal(broken?.status, "FAIL");
  assert.match(broken?.detail ?? "", /LLM_FALLBACK_API_KEY/);
});

test("the bounds contain the defaults of src/settings.js", () => {
  const { limits } = loadConfig({});
  for (const [key, { min, max }] of Object.entries(LIMIT_BOUNDS)) {
    const value = /** @type {Record<string, number>} */ (limits)[key] ?? Number.NaN;
    assert.ok(value >= min && value <= max, key);
  }
});

test("a PUBLIC_HOST of another host fails, and an address that is not up fails the health check", async (t) => {
  const { baseUrl, host } = await startServer(t, { mode: "enforce" });
  const wrongHost = byName(await runPreflight(baseUrl, productionEnv(host, { PUBLIC_HOST: "voice.example.com" }), { timeoutMs: 5000 }));
  assert.equal(wrongHost["PUBLIC_HOST matches the address"]?.status, "FAIL");
  const down = byName(await runPreflight("http://127.0.0.1:1", productionEnv(host), { timeoutMs: 1500 }));
  assert.equal(down.health?.status, "FAIL");
  const nonsense = await runPreflight("not a url", {});
  assert.equal(nonsense[0]?.status, "FAIL");
});

test("the workflows and the preflight script share one production address", () => {
  const read = (/** @type {string} */ name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  const constant = (/** @type {string} */ yaml) => /^\s*PUBLIC_BASE_URL:\s*"([^"]*)"/m.exec(yaml)?.[1];
  const uptime = constant(read("uptime.yml"));
  assert.ok(uptime, "uptime.yml has no PUBLIC_BASE_URL");
  assert.equal(constant(read("keepalive.yml")), uptime);
  assert.equal(productionBaseUrl(), uptime);
  // No third copy: the script and the runbook take the address from the workflow, or at most mention the same one.
  const script = readFileSync(new URL("../scripts/preflight-submission.js", import.meta.url), "utf8");
  assert.ok(!script.includes(".up.railway.app"), "the preflight script carries its own copy of the address");
  assert.ok(!readFileSync(new URL("../scripts/uptime-check.js", import.meta.url), "utf8").includes(".up.railway.app"));
});
