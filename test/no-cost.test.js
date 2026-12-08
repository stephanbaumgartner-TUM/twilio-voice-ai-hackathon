// @ts-check
// Guards the parts of rule zero in CLAUDE.md that a test can check: nothing in
// this repository may ask a hosting or CI provider for something that costs money.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

/** @param {string} path Relative to the repository root. */
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
/** @param {string} yaml */
const withoutComments = (yaml) => yaml.replace(/(^|\s)#.*$/gm, "");

test("the Render Blueprint asks only for free resources", () => {
  const blueprint = withoutComments(read("render.yaml"));
  const services = blueprint.split(/^\s*- type:/m).slice(1);
  assert.ok(services.length > 0, "the Blueprint declares no service");
  for (const service of services) {
    // Without an explicit plan Render picks a paid instance type and asks for a payment method.
    assert.match(service, /^\s*plan:\s*free\s*$/m, "every service needs `plan: free`");
  }
  const plans = [...blueprint.matchAll(/^\s*plan:\s*(\S+)/gm)].map((match) => match[1]);
  assert.deepEqual([...new Set(plans)], ["free"]);
  // None of these exists on the free plan.
  for (const paid of ["disk:", "databases:", "scaling:", "numInstances:", "previews:"]) {
    assert.ok(!blueprint.includes(paid), `the Blueprint uses ${paid} which costs money`);
  }
});

test("the Render Blueprint never configures a paid model API", () => {
  const blueprint = withoutComments(read("render.yaml"));
  assert.doesNotMatch(blueprint, /ANTHROPIC|OPENAI_API_KEY/);
  assert.doesNotMatch(blueprint, /LLM_PROVIDER[\s\S]{0,40}anthropic/);
});

test("the workflows run on GitHub's free standard runners only", () => {
  const directory = new URL("../.github/workflows/", import.meta.url);
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.length > 0);
  for (const file of files) {
    const runners = [...withoutComments(read(`.github/workflows/${file}`)).matchAll(/^\s*runs-on:\s*(.+?)\s*$/gm)].map(
      (match) => match[1],
    );
    assert.ok(runners.length > 0, `${file} declares no runner`);
    // Larger runners and self-hosted ones are billed or need paid infrastructure.
    for (const runner of runners) assert.equal(runner, "ubuntu-latest", `${file} runs on ${runner}`);
  }
});
