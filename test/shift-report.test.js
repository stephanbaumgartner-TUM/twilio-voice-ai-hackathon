// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { RULES, SERVER_SIGNALS } from "../src/call/mood.js";
import { MODEL_SIGNAL_NAMES } from "../src/call/signals.js";
import { shiftCodeLine } from "../src/characters/supervisor.js";
import { createRateLimiter } from "../src/shift/rate-limit.js";
import { moodChart } from "../src/shift/pages.js";
import { REPORT_TTL_MS, createShiftReports } from "../src/shift/reports.js";
import { SIGNAL_PHRASES, tipFor } from "../src/shift/text.js";
import { SimulatedCall } from "../sim/simulated-call.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";

const MARKER = "zebra-marker-9931";
const CALLER_NUMBER = "+15555550142";
const TEAM_TOKEN = "team-token-0123456789";

/** @param {string} signals @param {string} spoken */
const reply = (signals, spoken) => ({ deltas: [`[signals: ${signals}]\n`, spoken] });

/** A resolved shift in three rounds. */
const resolvedScript = () => [
  reply("apology, restated_problem", "Okay. So you know it is nine days late."),
  reply("ownership", "Fine. And you will chase it yourself?"),
  reply("concrete_step", "Right. Thank you. That actually helps."),
  { deltas: ["Nice work owning it. ", "Call again for the next shift."] },
];

/**
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof fakeClaude>[0]} script
 * @param {Parameters<typeof buildApp>[0]} [options]
 */
async function startApp(t, script, options = {}) {
  const logs = captureLogs(t, "debug");
  const { client, requests } = fakeClaude(script);
  const app = buildApp({ client, session: { closingDelayMs: () => 0 }, ...options });
  t.after(() => app.close());
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  return { app, baseUrl, requests, logs };
}

/** @param {import("node:test").TestContext} t @param {string} baseUrl */
function newCall(t, baseUrl) {
  const call = new SimulatedCall({ baseUrl, from: CALLER_NUMBER });
  t.after(() => call.hangup());
  return call;
}

/** The code of the next shift that starts. @param {ReturnType<typeof buildApp>} app */
function nextCode(app) {
  return new Promise((resolve) => {
    const stop = app.shiftReports.subscribe((event) => {
      if (event.type !== "start") return;
      stop();
      resolve(event.code);
    });
  });
}

/** Plays a whole resolved shift. @param {SimulatedCall} call */
async function playResolved(call) {
  await call.nextUnprompted();
  await call.say(`I am sorry, ${MARKER}, your parcel is late.`);
  await call.say("I will sort this out for you personally.");
  await call.say("I am sending a replacement today by express.");
  await call.nextUnprompted();
  await call.nextUnprompted();
  await call.nextUnprompted();
  await call.closed;
}

/**
 * Reads a server-sent event stream.
 *
 * @param {import("node:test").TestContext} t
 * @param {string} url
 */
async function openStream(t, url) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(url, { signal: controller.signal });
  /** @type {{ event: string, data: any }[]} */
  const events = [];
  /** @type {(() => void)[]} */
  let waiters = [];
  const done = (async () => {
    if (!response.body) return;
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of /** @type {any} */ (response.body)) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
        }
        for (const wake of waiters.splice(0)) wake();
      }
    } catch {
      // aborted
    }
    for (const wake of waiters.splice(0)) wake();
  })();
  return {
    response,
    events,
    done,
    /** @param {() => boolean} predicate */
    async until(predicate) {
      const deadline = Date.now() + 10_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error("timed out waiting for stream events");
        await new Promise((resolve) => {
          waiters.push(() => resolve(undefined));
          setTimeout(resolve, 200);
        });
      }
    },
  };
}

test("the shift code is spoken digit by digit", () => {
  assert.equal(shiftCodeLine("4712"), "Your shift code is four, seven, one, two.");
  assert.equal(shiftCodeLine("0009"), "Your shift code is zero, zero, zero, nine.");
});

test("after the debrief the supervisor speaks the code, `end` waits for it, and no model is asked for it", async (t) => {
  /** @type {string[]} */
  const delays = [];
  const { app, baseUrl, requests } = await startApp(t, resolvedScript(), {
    session: { closingDelayMs: (text) => (delays.push(text), 0) },
  });
  const code = nextCode(app);
  const call = newCall(t, baseUrl);
  await call.setup();
  await playResolved(call);

  const spoken = call.received.filter((message) => message.type === "text");
  const lastUtterance = spoken.slice(spoken.findLastIndex((message) => message.lang)).map((message) => message.token).join("");
  assert.equal(lastUtterance, shiftCodeLine(/** @type {string} */ (await code)));
  assert.equal(spoken.at(-1).last, true);
  assert.equal(call.received.at(-1).type, "end");
  // The playback estimate covers the debrief and the sentence with the code.
  assert.equal(delays.length, 1);
  assert.ok(delays[0]?.includes("Nice work owning it."));
  assert.ok(delays[0]?.endsWith(lastUtterance));
  assert.equal(requests.length, 4, "the code costs no model request");
  assert.deepEqual(call.protocolErrors, []);
});

test("the shift page has one point per round, plain-English techniques, the outcome and a tip, and no caller text or number", async (t) => {
  const { app, baseUrl, requests, logs } = await startApp(t, resolvedScript());
  const started = nextCode(app);
  const call = newCall(t, baseUrl);
  await call.setup();
  const shift = /** @type {string} */ (await started);
  await playResolved(call);
  const requestsBefore = requests.length;

  const response = await fetch(`${baseUrl}/shift/${shift}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  const html = await response.text();

  assert.equal((html.match(/class="pt /g) ?? []).length, 3, "one point per round");
  assert.match(html, /<svg/);
  assert.match(html, /Resolved\. The customer is satisfied\./);
  assert.match(html, /You apologised/);
  assert.match(html, /You said the problem back to them/);
  assert.match(html, /You took ownership/);
  assert.match(html, /You offered a concrete next step/);
  assert.match(html, /Tip for next time/);
  assert.match(html, /never used one technique, so try to /);
  assert.doesNotMatch(html, new RegExp(MARKER));
  assert.doesNotMatch(html, /parcel|nine days|replacement|express|chase/i);
  assert.doesNotMatch(html, /\+?1?5555550142|5550142/);
  assert.doesNotMatch(html, /(?:src|href)="https?:|url\(|@import/, "nothing is loaded from another server");
  assert.equal(requests.length, requestsBefore, "a page costs no model request");

  // Unknown, malformed and expired codes are a 404 page without any report data.
  assert.equal((await fetch(`${baseUrl}/shift/0000x`)).status, 404);
  const missing = String((Number(shift) + 1) % 10_000).padStart(4, "0");
  assert.equal((await fetch(`${baseUrl}/shift/${missing}`)).status, 404);

  // The logs stay content-free: no marker, no number, no shift code.
  const text = logs.join("\n");
  assert.doesNotMatch(text, new RegExp(`${MARKER}|5550142|"${shift}"`));
});

test("/live sends the snapshot, one round event per round and the end, for a code", async (t) => {
  const { app, baseUrl } = await startApp(t, resolvedScript());
  const code = nextCode(app);
  const call = newCall(t, baseUrl);
  await call.setup();
  const stream = await openStream(t, `${baseUrl}/live/stream?code=${await code}`);
  assert.match(stream.response.headers.get("content-type") ?? "", /text\/event-stream/);
  await stream.until(() => stream.events.length >= 1);
  assert.equal(stream.events[0]?.event, "snapshot");
  assert.equal(stream.events[0]?.data.rounds.length, 0);

  await call.nextUnprompted();
  await call.say(`Sorry about that, ${MARKER}.`);
  await stream.until(() => stream.events.filter((e) => e.event === "round").length === 1);
  await call.say("I will sort this out for you personally.");
  await call.say("I am sending a replacement today by express.");
  await call.closed;
  await stream.until(() => stream.events.some((e) => e.event === "end"));
  await stream.done;

  const rounds = stream.events.filter((e) => e.event === "round");
  assert.deepEqual(
    rounds.map((e) => e.data.round),
    [1, 2, 3],
  );
  assert.equal(rounds[0]?.data.techniques[0]?.text, "You apologised");
  assert.equal(stream.events.at(-1)?.event, "end");
  assert.equal(stream.events.at(-1)?.data.outcome, "resolved");
  assert.doesNotMatch(JSON.stringify(stream.events), new RegExp(`${MARKER}|5550142`));
});

test("a stream opened after the call has the whole curve in its snapshot and closes", async (t) => {
  const { app, baseUrl } = await startApp(t, resolvedScript());
  const code = nextCode(app);
  const call = newCall(t, baseUrl);
  await call.setup();
  await playResolved(call);
  const stream = await openStream(t, `${baseUrl}/live/stream?code=${await code}`);
  await stream.done;
  assert.equal(stream.events.length, 1);
  assert.equal(stream.events[0]?.data.rounds.length, 3);
  assert.equal(stream.events[0]?.data.finished, true);
});

test("video mode follows the latest call from a team number, and only those", async (t) => {
  const { baseUrl } = await startApp(t, [...resolvedScript(), ...resolvedScript()], { teamNumbers: [CALLER_NUMBER], teamViewToken: TEAM_TOKEN });
  const stream = await openStream(t, `${baseUrl}/live/stream?team=${TEAM_TOKEN}`);
  await stream.until(() => stream.events.length === 1);
  assert.equal(stream.events[0]?.data.waiting, true);

  // A stranger's call does not show up.
  const stranger = new SimulatedCall({ baseUrl, from: "+15555550999" });
  t.after(() => stranger.hangup());
  await stranger.setup();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stream.events.length, 1);
  await stranger.hangup();

  const call = newCall(t, baseUrl);
  await call.setup();
  await stream.until(() => stream.events.length === 2);
  assert.equal(stream.events[1]?.event, "snapshot");
  assert.equal(stream.events[1]?.data.waiting, false);
  await playResolved(call);
  await stream.until(() => stream.events.some((e) => e.event === "end"));
  assert.equal(stream.events.filter((e) => e.event === "round").length, 3);
  assert.doesNotMatch(JSON.stringify(stream.events), /5550142|5550999/);

  const page = await (await fetch(`${baseUrl}/live?team=${TEAM_TOKEN}`)).text();
  assert.match(page, /params\.get\("team"\)/);
  assert.doesNotMatch(page, new RegExp(`5550142|5550999|${TEAM_TOKEN}`));
  assert.doesNotMatch(await (await fetch(`${baseUrl}/live`)).text(), /params\.get\("team"\)/);
});

test("without team numbers there is no video mode", async (t) => {
  const { baseUrl } = await startApp(t, [], { teamNumbers: [], teamViewToken: TEAM_TOKEN });
  assert.equal((await fetch(`${baseUrl}/live/stream?team=${TEAM_TOKEN}`)).status, 400);
  assert.doesNotMatch(await (await fetch(`${baseUrl}/live?team=${TEAM_TOKEN}`)).text(), /params\.get\("team"\)/);
});

test("the video mode needs the exact token; anything else is a normal /live request", async (t) => {
  const none = await startApp(t, [], { teamNumbers: [CALLER_NUMBER], teamViewToken: "" });
  assert.equal((await fetch(`${none.baseUrl}/live/stream?team=anything`)).status, 400, "no token configured");
  assert.doesNotMatch(await (await fetch(`${none.baseUrl}/live?team=anything`)).text(), /params\.get\("team"\)/);

  const { baseUrl, logs } = await startApp(t, [], { teamNumbers: [CALLER_NUMBER], teamViewToken: TEAM_TOKEN });
  const wrongSameLength = TEAM_TOKEN.replace(/.$/, "x");
  for (const wrong of [wrongSameLength, "short", `${TEAM_TOKEN}0`, "", "1"]) {
    const response = await fetch(`${baseUrl}/live/stream?team=${wrong}`);
    assert.equal(response.status, 400, `wrong token "${wrong.length}" characters`);
    assert.equal(await response.text(), await (await fetch(`${baseUrl}/live/stream`)).text(), "same answer as no team mode");
    assert.doesNotMatch(await (await fetch(`${baseUrl}/live?team=${wrong}`)).text(), /params\.get\("team"\)/);
  }
  const right = await openStream(t, `${baseUrl}/live/stream?team=${TEAM_TOKEN}`);
  await right.until(() => right.events.length === 1);
  assert.equal(right.events[0]?.data.waiting, true);
  assert.match(await (await fetch(`${baseUrl}/live?team=${TEAM_TOKEN}`)).text(), /params\.get\("team"\)/);
  assert.doesNotMatch(logs.join("\n"), new RegExp(TEAM_TOKEN.slice(0, 10)), "the token is never logged");
});

test("a team token without team numbers switches the video mode off with one warning", async (t) => {
  const { baseUrl, logs } = await startApp(t, [], { teamNumbers: [], teamViewToken: TEAM_TOKEN });
  assert.equal((await fetch(`${baseUrl}/live/stream?team=${TEAM_TOKEN}`)).status, 400);
  const warnings = parseLogs(logs).filter((line) => line.event === "config_warning");
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]?.reason), /TEAM_TEST_NUMBERS/);
  assert.doesNotMatch(logs.join("\n"), new RegExp(TEAM_TOKEN.slice(0, 10)));
});

test("a token shorter than sixteen characters switches the video mode off with one warning that does not name it", async (t) => {
  const short = "short-secret-1";
  const { baseUrl, logs } = await startApp(t, [], { teamNumbers: [CALLER_NUMBER], teamViewToken: short });
  assert.equal((await fetch(`${baseUrl}/live/stream?team=${short}`)).status, 400);
  const warnings = parseLogs(logs).filter((line) => line.event === "config_warning");
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]?.reason), /TEAM_VIEW_TOKEN/);
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(short));
});

test("the live page is one self-contained document", async (t) => {
  const { baseUrl } = await startApp(t, []);
  const html = await (await fetch(`${baseUrl}/live`)).text();
  assert.match(html, /EventSource/);
  assert.match(html, /<style>/);
  assert.doesNotMatch(html, /(?:src|href)="https?:|<script src|url\(|@import/);
  assert.equal((await fetch(`${baseUrl}/live/stream?code=12`)).status, 400);
  assert.equal((await fetch(`${baseUrl}/live/stream?code=1234`)).status, 404);
});

test("pages are rate limited per client, lookups of unknown codes over all clients", async (t) => {
  const { baseUrl } = await startApp(t, [], { shiftPages: { pageLimit: { max: 3, windowMs: 60_000 }, missLimit: { max: 100, windowMs: 60_000 } } });
  assert.deepEqual(
    await Promise.all([1, 2, 3, 4].map(async () => (await fetch(`${baseUrl}/live`)).status)).then((s) => s.sort()),
    [200, 200, 200, 429],
  );
  // Another client address has its own budget.
  const other = await fetch(`${baseUrl}/live`, { headers: { "x-forwarded-for": "203.0.113.9" } });
  assert.equal(other.status, 200);

  const guess = await startApp(t, [], { shiftPages: { pageLimit: { max: 100, windowMs: 60_000 }, missLimit: { max: 2, windowMs: 60_000 } } });
  /** @type {number[]} */
  const statuses = [];
  for (const [index, code] of ["1111", "2222", "3333"].entries()) {
    statuses.push((await fetch(`${guess.baseUrl}/shift/${code}`, { headers: { "x-forwarded-for": `203.0.113.${index}` } })).status);
  }
  assert.deepEqual(statuses, [404, 404, 429]);
});

test("open streams are capped, and stopping the server closes them", async (t) => {
  const { app, baseUrl } = await startApp(t, [], { teamNumbers: [CALLER_NUMBER], teamViewToken: TEAM_TOKEN, shiftPages: { maxStreams: 2, maxStreamsPerIp: 1 } });
  const first = await openStream(t, `${baseUrl}/live/stream?team=${TEAM_TOKEN}`);
  await first.until(() => first.events.length === 1);
  assert.equal((await fetch(`${baseUrl}/live/stream?team=${TEAM_TOKEN}`)).status, 503, "one stream per client");
  const second = await fetch(`${baseUrl}/live/stream?team=${TEAM_TOKEN}`, { headers: { "x-forwarded-for": "203.0.113.1" } });
  assert.equal(second.status, 200);
  const third = await fetch(`${baseUrl}/live/stream?team=${TEAM_TOKEN}`, { headers: { "x-forwarded-for": "203.0.113.2" } });
  assert.equal(third.status, 503, "the global cap");
  await second.body?.cancel();
  await app.close();
  await first.done;
});

test("reports expire after seven days and the store stays bounded", () => {
  let time = 1_000;
  const codes = ["1111", "1111", "2222", "3333", "4444"];
  const reports = createShiftReports({ now: () => time, newCode: () => codes.shift() ?? "9999", maxReports: 3 });
  const first = reports.start();
  assert.equal(first.code, "1111");
  const second = reports.start();
  assert.equal(second.code, "2222", "a code in use is not handed out twice");
  assert.ok(reports.get("1111"));
  time += REPORT_TTL_MS - 1;
  assert.ok(reports.get("1111"));
  time += 2;
  assert.equal(reports.get("1111"), null);
  assert.equal(reports.size, 0);
  for (let i = 0; i < 5; i++) reports.start();
  assert.ok(reports.size <= 3);
});

test("a call without a debrief still closes its report with how it ended", async (t) => {
  const { app, baseUrl } = await startApp(t, [reply("apology", "Okay.")]);
  const code = nextCode(app);
  const call = newCall(t, baseUrl);
  await call.setup();
  await call.nextUnprompted();
  await call.say("Sorry.");
  await call.hangup();
  const shift = /** @type {string} */ (await code);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const report = app.shiftReports.get(shift);
  assert.equal(report?.outcome, "hung_up");
  assert.equal(report?.rounds.length, 1);
  const html = await (await fetch(`${baseUrl}/shift/${shift}`)).text();
  assert.match(html, /The call ended before the debrief\./);
  assert.match(html, /no tip/);
});

test("every signal has a phrase, and the tip comes from the evaluation only", () => {
  assert.deepEqual(Object.keys(SIGNAL_PHRASES).sort(), [...MODEL_SIGNAL_NAMES, ...SERVER_SIGNALS].sort());
  for (const name of Object.keys(RULES)) assert.ok(name in SIGNAL_PHRASES, name);
  const base = {
    outcome: /** @type {const} */ ("walked_out"),
    startMood: 7,
    endMood: 10,
    moodCurve: [9, 10],
    rounds: 2,
    signals: {},
    bestRound: null,
    worstRound: null,
    missingTechniques: /** @type {string[]} */ ([]),
  };
  assert.equal(tipFor(base), "A clean shift. Call again for a tougher customer.");
  assert.equal(
    tipFor({
      ...base,
      worstRound: { round: 2, moodBefore: 9, moodAfter: 10, change: 1, signals: ["policy_recital"], silence: false },
      missingTechniques: ["empathy", "ownership"],
    }),
    "The hardest moment was round 2, when you quoted policy. Next time skip the rules and say what you can do for them. You never used one technique, so try to say you understand how frustrating it is.",
  );
  assert.match(
    tipFor({ ...base, worstRound: { round: 1, moodBefore: 7, moodAfter: 8, change: 1, signals: ["silence"], silence: true } }),
    /left them waiting\. Next time say something/i,
  );
});

test("the chart has a point per round and copes with no rounds", () => {
  assert.equal((moodChart(7, [], 3).match(/class="pt /g) ?? []).length, 0);
  const svg = moodChart(7, [{ mood: 5, change: -2 }, { mood: 6, change: 1 }, { mood: 6, change: 0 }], 3);
  assert.equal((svg.match(/class="pt /g) ?? []).length, 3);
  assert.match(svg, /calmer/);
  assert.match(svg, /angrier/);
});

test("the rate limiter counts per key and window", () => {
  let time = 0;
  const limiter = createRateLimiter({ max: 2, windowMs: 1000, now: () => time });
  assert.deepEqual([limiter.hit("a"), limiter.hit("a"), limiter.hit("a"), limiter.hit("b")], [true, true, false, true]);
  time = 1000;
  assert.equal(limiter.hit("a"), true);
});
