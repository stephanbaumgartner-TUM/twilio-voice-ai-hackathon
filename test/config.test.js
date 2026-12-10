// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_BASE_URL, DEFAULT_MODEL, loadConfig } from "../src/settings.js";

test("the default is the free OpenAI-compatible provider, at Gemini's lowest thinking level", () => {
  const { llm } = loadConfig({});
  assert.equal(llm.provider, "openai-compatible");
  assert.equal(llm.baseUrl, DEFAULT_BASE_URL);
  assert.equal(llm.model, DEFAULT_MODEL);
  assert.equal(llm.model, "gemini-3.5-flash-lite");
  assert.equal(llm.maxTokens, 1024);
  assert.deepEqual(llm.requestOptions, { reasoning_effort: "minimal" });
  assert.equal(llm.fallback, null);
});

test("the Gemini default field is only sent to the default provider and model, and LLM_REQUEST_OPTIONS replaces it", () => {
  assert.deepEqual(loadConfig({ LLM_MODEL: "other-model" }).llm.requestOptions, {});
  assert.deepEqual(loadConfig({ LLM_BASE_URL: "http://other" }).llm.requestOptions, {});
  assert.deepEqual(loadConfig({ LLM_REQUEST_OPTIONS: "{}" }).llm.requestOptions, {});
  assert.deepEqual(loadConfig({ LLM_REQUEST_OPTIONS: '{"temperature":0.5}' }).llm.requestOptions, { temperature: 0.5 });
});

test("the anthropic provider keeps its previous defaults", () => {
  const { llm } = loadConfig({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k", LLM_API_KEY: "other" });
  assert.equal(llm.model, "claude-opus-5-5");
  assert.equal(llm.maxTokens, 16000);
  assert.equal(llm.apiKey, "k");
  assert.deepEqual(llm.requestOptions, {
    output_config: { effort: "low" },
    cache_control: { type: "ephemeral" },
  });
});

test("environment values replace the defaults", () => {
  const { llm } = loadConfig({
    LLM_API_KEY: "k",
    LLM_MODEL: "m",
    LLM_MAX_TOKENS: "200",
    LLM_REQUEST_OPTIONS: '{"temperature":0.5}',
    LLM_FALLBACK_BASE_URL: "http://fb",
    LLM_FALLBACK_API_KEY: "fk",
    LLM_FALLBACK_MODEL: "fm",
  });
  assert.equal(llm.model, "m");
  assert.equal(llm.maxTokens, 200);
  assert.deepEqual(llm.requestOptions, { temperature: 0.5 });
  assert.deepEqual(llm.fallback, { baseUrl: "http://fb", apiKey: "fk", model: "fm", requestOptions: {} });
});

test("malformed settings are startup errors that do not quote the value", () => {
  for (const value of ["not json", "[1]", "42", "null", '"text"']) {
    assert.throws(
      () => loadConfig({ LLM_REQUEST_OPTIONS: value }),
      (/** @type {Error} */ error) => /LLM_REQUEST_OPTIONS must be a JSON object/.test(error.message) && !error.message.includes(value),
    );
  }
  assert.throws(() => loadConfig({ LLM_MAX_TOKENS: "abc" }), /LLM_MAX_TOKENS/);
  assert.throws(() => loadConfig({ LLM_MAX_TOKENS: "0" }), /LLM_MAX_TOKENS/);
  assert.throws(() => loadConfig({ LLM_PROVIDER: "openai" }), /LLM_PROVIDER/);
});

const RESERVED = ["model", "max_tokens", "system", "messages", "tools", "stream", "n"];

test("request options must not set a field the service sets itself, and the error names variable and field", () => {
  for (const field of RESERVED) {
    const options = JSON.stringify({ temperature: 0.2, [field]: 1 });
    assert.throws(
      () => loadConfig({ LLM_REQUEST_OPTIONS: options }),
      (/** @type {Error} */ error) =>
        error.message.includes("LLM_REQUEST_OPTIONS") && error.message.includes(field) && !error.message.includes("temperature"),
      field,
    );
    assert.throws(
      () => loadConfig({ LLM_FALLBACK_BASE_URL: "http://fb", LLM_FALLBACK_REQUEST_OPTIONS: options }),
      (/** @type {Error} */ error) => error.message.includes("LLM_FALLBACK_REQUEST_OPTIONS") && error.message.includes(field),
      field,
    );
  }
  assert.throws(() => loadConfig({ LLM_REQUEST_OPTIONS: '{"stream":false,"n":2}' }), /stream, n/);
});

test("the fallback has request options of its own", () => {
  const { llm } = loadConfig({
    LLM_REQUEST_OPTIONS: '{"reasoning_effort":"minimal"}',
    LLM_FALLBACK_BASE_URL: "http://fb",
    LLM_FALLBACK_REQUEST_OPTIONS: '{"top_k":3}',
  });
  assert.deepEqual(llm.requestOptions, { reasoning_effort: "minimal" });
  assert.deepEqual(llm.fallback?.requestOptions, { top_k: 3 });
  assert.deepEqual(loadConfig({ LLM_FALLBACK_BASE_URL: "http://fb" }).llm.fallback?.requestOptions, {});
  assert.throws(
    () => loadConfig({ LLM_FALLBACK_BASE_URL: "http://fb", LLM_FALLBACK_REQUEST_OPTIONS: "[1]" }),
    /LLM_FALLBACK_REQUEST_OPTIONS must be a JSON object/,
  );
});

test("base URLs must be http or https URLs, and the error never quotes the value", () => {
  for (const name of ["LLM_BASE_URL", "LLM_FALLBACK_BASE_URL"]) {
    for (const value of ["not a url", "llm.internal/api", "ftp://example.com", "file:///etc/passwd", "javascript:alert(1)"]) {
      assert.throws(
        () => loadConfig({ [name]: value }),
        (/** @type {Error} */ error) => error.message.includes(name) && !error.message.includes(value),
        `${name}=${value}`,
      );
    }
    assert.doesNotThrow(() => loadConfig({ [name]: "https://api.example.com/v1/" }));
    assert.doesNotThrow(() => loadConfig({ [name]: "http://127.0.0.1:8081/v1" }));
  }
});

test("a base URL with credentials, a query string or a fragment is a startup error that does not quote it", () => {
  for (const name of ["LLM_BASE_URL", "LLM_FALLBACK_BASE_URL"]) {
    for (const value of [
      "https://user:PRIVATE@api.example.com/v1",
      "https://PRIVATE@api.example.com/v1",
      "https://api.example.com/v1?key=PRIVATE",
      "https://api.example.com/v1#PRIVATE",
    ]) {
      assert.throws(
        () => loadConfig({ [name]: value }),
        (/** @type {Error} */ error) => error.message.includes(name) && !error.message.includes("PRIVATE"),
        `${name}=${value}`,
      );
    }
  }
});

test("a fallback provider with the anthropic provider is a startup error, not silently ignored", () => {
  assert.throws(
    () => loadConfig({ LLM_PROVIDER: "anthropic", LLM_FALLBACK_BASE_URL: "http://fb" }),
    /LLM_FALLBACK_BASE_URL is set, but a fallback provider only exists for LLM_PROVIDER=openai-compatible/,
  );
});

test("fallback settings without a fallback base URL are a startup error", () => {
  for (const name of ["LLM_FALLBACK_API_KEY", "LLM_FALLBACK_MODEL", "LLM_FALLBACK_REQUEST_OPTIONS"]) {
    assert.throws(
      () => loadConfig({ [name]: "{}" }),
      (/** @type {Error} */ error) => error.message.includes(name) && error.message.includes("LLM_FALLBACK_BASE_URL") && !error.message.includes("{}"),
      name,
    );
    assert.equal(loadConfig({ [name]: "" }).llm.fallback, null, "an empty value counts as not set");
  }
  assert.throws(() => loadConfig({ LLM_FALLBACK_API_KEY: "SECRET-KEY" }), (/** @type {Error} */ error) => !error.message.includes("SECRET-KEY"));
});

test("the removed ANTHROPIC_MODEL and ANTHROPIC_EFFORT are a startup error that points to the new settings", () => {
  assert.throws(() => loadConfig({ ANTHROPIC_MODEL: "claude-haiku-5" }), /ANTHROPIC_MODEL.*LLM_MODEL/);
  assert.throws(() => loadConfig({ LLM_PROVIDER: "anthropic", ANTHROPIC_EFFORT: "high" }), /ANTHROPIC_EFFORT.*LLM_REQUEST_OPTIONS/);
  assert.doesNotThrow(() => loadConfig({ ANTHROPIC_MODEL: "", ANTHROPIC_EFFORT: "" }));
});

test("settings.js reads no .env file: a broken .env in the working directory changes nothing", () => {
  const directory = mkdtempSync(`${tmpdir()}/config-test-`);
  try {
    writeFileSync(`${directory}/.env`, "LLM_REQUEST_OPTIONS=not json\nLLM_BASE_URL=nonsense\nANTHROPIC_MODEL=x\n");
    const root = fileURLToPath(new URL("..", import.meta.url));
    for (const module of ["src/settings.js", "src/config.js", "src/app.js"]) {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(`${root}${module}`)})`], {
        cwd: directory,
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${module}: ${result.stderr.slice(0, 300)}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("memory: without any setting there is no database and no folder", () => {
  assert.deepEqual(loadConfig({}).memory, { databaseUrl: "", authToken: "", dataDir: "" });
});

test("memory: a Turso URL with its token, and a data folder, are read", () => {
  const { memory } = loadConfig({
    TURSO_DATABASE_URL: "libsql://name-org.turso.io",
    TURSO_AUTH_TOKEN: "t",
    DATA_DIR: "data",
  });
  assert.deepEqual(memory, { databaseUrl: "libsql://name-org.turso.io", authToken: "t", dataDir: "data" });
  assert.equal(loadConfig({ TURSO_DATABASE_URL: "https://name-org.turso.io", TURSO_AUTH_TOKEN: "t" }).memory.databaseUrl, "https://name-org.turso.io");
  assert.equal(loadConfig({ DATA_DIR: "data" }).memory.dataDir, "data");
});

test("memory: bad Turso settings stop the start, and the message names the variable but never quotes a value", () => {
  const cases = [
    [{ TURSO_AUTH_TOKEN: "secret-token-value" }, /TURSO_AUTH_TOKEN is set, but TURSO_DATABASE_URL is not/],
    [{ TURSO_DATABASE_URL: "libsql://name-org.turso.io" }, /TURSO_DATABASE_URL is set, but TURSO_AUTH_TOKEN is not/],
    [{ TURSO_DATABASE_URL: "http://name-org.turso.io", TURSO_AUTH_TOKEN: "t" }, /TURSO_DATABASE_URL must be a libsql:\/\/ or https:\/\//],
    [{ TURSO_DATABASE_URL: "file:memory.db", TURSO_AUTH_TOKEN: "t" }, /TURSO_DATABASE_URL must be/],
    [{ TURSO_DATABASE_URL: "not a url, hunter2", TURSO_AUTH_TOKEN: "t" }, /TURSO_DATABASE_URL must be/],
    [{ TURSO_DATABASE_URL: "libsql://user:hunter2@name-org.turso.io", TURSO_AUTH_TOKEN: "t" }, /must not contain a user name/],
    [{ TURSO_DATABASE_URL: "libsql://name-org.turso.io?authToken=hunter2", TURSO_AUTH_TOKEN: "t" }, /must not contain a user name/],
  ];
  for (const [env, message] of /** @type {[Record<string, string>, RegExp][]} */ (cases)) {
    assert.throws(
      () => loadConfig(env),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, message);
        assert.ok(!/hunter2|secret-token-value|name-org/.test(error.message));
        return true;
      },
    );
  }
});

test("KEEP_AWAKE_SECONDS is off by default and takes 0 or 60 to 600 whole seconds", () => {
  assert.equal(loadConfig({}).keepAwakeSeconds, 0);
  assert.equal(loadConfig({ KEEP_AWAKE_SECONDS: "" }).keepAwakeSeconds, 0);
  assert.equal(loadConfig({ KEEP_AWAKE_SECONDS: "0" }).keepAwakeSeconds, 0);
  assert.equal(loadConfig({ KEEP_AWAKE_SECONDS: "60" }).keepAwakeSeconds, 60);
  assert.equal(loadConfig({ KEEP_AWAKE_SECONDS: "300" }).keepAwakeSeconds, 300);
  assert.equal(loadConfig({ KEEP_AWAKE_SECONDS: "600" }).keepAwakeSeconds, 600);
});

test("an invalid KEEP_AWAKE_SECONDS stops the start, names the variable and does not print the value", () => {
  for (const value of ["-1", "30", "59", "601", "abc", "12.5"]) {
    assert.throws(
      () => loadConfig({ KEEP_AWAKE_SECONDS: value }),
      (error) => error instanceof Error && error.message.includes("KEEP_AWAKE_SECONDS") && !error.message.includes(value),
      value,
    );
  }
});
