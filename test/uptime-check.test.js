// @ts-check
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { checkUptime } from "../scripts/uptime-check.js";

/**
 * A local server whose answer the test chooses per request.
 *
 * @param {import("node:test").TestContext} t
 * @param {(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, count: number) => void} handler
 */
async function serve(t, handler) {
  let count = 0;
  const server = createServer((request, response) => {
    count += 1;
    handler(request, response, count);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { url: `http://127.0.0.1:${port}`, requests: () => count };
}

/** @param {import("node:http").ServerResponse} response @param {number} status @param {string} body */
const answer = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(body);
};

/** The injected pause records its length and returns at once. */
function pauses() {
  /** @type {number[]} */
  const calls = [];
  return { calls, sleep: async (/** @type {number} */ ms) => void calls.push(ms) };
}

/** @param {Parameters<typeof checkUptime>[1]} [extra] */
function options(extra = {}) {
  /** @type {string[]} */
  const lines = [];
  const pause = pauses();
  return { lines, pause, options: { log: (/** @type {string} */ line) => lines.push(line), sleep: pause.sleep, timeoutMs: 2000, pauseMs: 60_000, ...extra } };
}

test("a healthy service passes after one request without a pause", async (t) => {
  const { url, requests } = await serve(t, (_request, response) => answer(response, 200, '{"status":"ok","uptimeSeconds":12}'));
  const run = options();
  assert.equal(await checkUptime(url, run.options), true);
  assert.equal(requests(), 1);
  assert.deepEqual(run.pause.calls, []);
});

test("a service that always fails is down after exactly two attempts and one pause", async (t) => {
  const { url, requests } = await serve(t, (_request, response) => answer(response, 503, '{"error":"secret-looking-text"}'));
  const run = options();
  assert.equal(await checkUptime(url, run.options), false);
  assert.equal(requests(), 2);
  assert.deepEqual(run.pause.calls, [60_000]);
  assert.match(run.lines.join("\n"), /DOWN/);
});

test("a service that fails once and recovers passes", async (t) => {
  const { url, requests } = await serve(t, (_request, response, count) =>
    count === 1 ? answer(response, 502, "bad gateway") : answer(response, 200, '{"status":"ok"}'),
  );
  const run = options();
  assert.equal(await checkUptime(url, run.options), true);
  assert.equal(requests(), 2);
  assert.deepEqual(run.pause.calls, [60_000]);
});

test("200 with another body is not healthy", async (t) => {
  for (const body of ['{"status":"degraded"}', "<html>welcome</html>", "[]", "null", '{"status":"OK"}', ""]) {
    const { url, requests } = await serve(t, (_request, response) => answer(response, 200, body));
    const run = options();
    assert.equal(await checkUptime(url, run.options), false, body);
    assert.equal(requests(), 2);
  }
});

test("a redirect is not healthy and is not followed", async (t) => {
  const target = await serve(t, (_request, response) => answer(response, 200, '{"status":"ok"}'));
  const { url } = await serve(t, (_request, response) => {
    response.writeHead(302, { location: `${target.url}/health` });
    response.end();
  });
  assert.equal(await checkUptime(url, options().options), false);
  assert.equal(target.requests(), 0);
});

test("a refused connection fails after two attempts", async () => {
  // A port that was open a moment ago and is closed now.
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (closed.address());
  await new Promise((resolve) => closed.close(resolve));
  const run = options();
  assert.equal(await checkUptime(`http://127.0.0.1:${port}`, run.options), false);
  assert.equal(run.lines.filter((line) => line.includes("FAILED")).length, 2);
  assert.match(run.lines.join("\n"), /ECONNREFUSED/);
});

test("a hanging server fails within the injected timeout", async (t) => {
  const { url, requests } = await serve(t, () => {
    // Never answers.
  });
  const run = options({ timeoutMs: 150 });
  const started = Date.now();
  assert.equal(await checkUptime(url, run.options), false);
  assert.equal(requests(), 2);
  assert.ok(Date.now() - started < 5000, "two attempts of 150 ms must not take seconds");
  assert.match(run.lines.join("\n"), /no complete answer/);
});

test("a server that sends the headers and then stalls on the body also times out", async (t) => {
  const { url } = await serve(t, (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"status":');
  });
  const run = options({ timeoutMs: 150 });
  assert.equal(await checkUptime(url, run.options), false);
});

test("the output never contains a response body, and an endless body is cut off", async (t) => {
  const { url } = await serve(t, (_request, response) => {
    response.writeHead(200);
    response.end(`TOP-SECRET-BODY ${"x".repeat(100_000)}`);
  });
  const run = options();
  assert.equal(await checkUptime(url, run.options), false);
  const output = run.lines.join("\n");
  assert.doesNotMatch(output, /TOP-SECRET-BODY|xxxx/);
  assert.ok(output.length < 600);
});

test("a healthy-looking answer followed by a long tail is not ours and is not healthy", async (t) => {
  // Cut to its first bytes this would parse as the health answer.
  const { url } = await serve(t, (_request, response) => answer(response, 200, `{"status":"ok"}${" ".repeat(10_000)}`));
  const run = options();
  assert.equal(await checkUptime(url, run.options), false);
  assert.match(run.lines.join("\n"), /too long to be a health answer/);
});

test("an address with a password or a path is refused and the password is not printed", async () => {
  const run = options();
  assert.equal(await checkUptime("not a url", run.options), false);
  assert.equal(await checkUptime("ftp://example.com", run.options), false);
  assert.equal(await checkUptime("https://example.com/some/path", run.options), false);
  /** @type {unknown[]} */
  const fetchCalls = [];
  const sneaky = options({ fetch: /** @type {typeof fetch} */ (async (/** @type {any} */ input) => (fetchCalls.push(input), new Response('{"status":"ok"}'))) });
  assert.equal(await checkUptime("https://user:hunter2@example.com", sneaky.options), true);
  assert.doesNotMatch(sneaky.lines.join("\n"), /hunter2|user/);
  assert.deepEqual(fetchCalls, ["https://example.com/health"]);
});
