// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BASE_URL, DEFAULT_MODEL, loadConfig } from "../src/config.js";

test("the default is the free OpenAI-compatible provider with thinking switched off", () => {
  const { llm } = loadConfig({});
  assert.equal(llm.provider, "openai-compatible");
  assert.equal(llm.baseUrl, DEFAULT_BASE_URL);
  assert.equal(llm.model, DEFAULT_MODEL);
  assert.equal(llm.maxTokens, 512);
  assert.deepEqual(llm.requestOptions, { reasoning_effort: "none" });
  assert.equal(llm.fallback, null);
});

test("another model does not inherit the thinking setting of the default model", () => {
  assert.deepEqual(loadConfig({ LLM_MODEL: "other" }).llm.requestOptions, {});
  assert.deepEqual(loadConfig({ LLM_BASE_URL: "http://x" }).llm.requestOptions, {});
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
  assert.deepEqual(llm.fallback, { baseUrl: "http://fb", apiKey: "fk", model: "fm" });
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
