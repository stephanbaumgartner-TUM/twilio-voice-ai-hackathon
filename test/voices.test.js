// @ts-check
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { createLimits } from "../src/limits.js";
import { loadConfig } from "../src/settings.js";
import { relayTwiml } from "../src/twiml.js";
import {
  AUDITION_SENTENCE,
  CUSTOMER_CANDIDATES,
  DEFAULT_CUSTOMER_THREE_VOICE,
  DEFAULT_CUSTOMER_TWO_VOICE,
  DEFAULT_CUSTOMER_VOICE,
  DEFAULT_SUPERVISOR_VOICE,
  SUPERVISOR_CANDIDATES,
  auditionLines,
} from "../src/voices.js";
import { captureLogs, parseLogs } from "./capture-logs.js";
import { fakeClaude } from "./fake-claude.js";
import { parseTwiml } from "../sim/twiml.js";

const ID = "21m00Tcm4TlvDq8ikWAM";

test("the voices default to the first candidate of each character, with distinct language codes", () => {
  const { relay } = loadConfig({});
  assert.equal(relay.voices.customer, DEFAULT_CUSTOMER_VOICE);
  assert.equal(relay.voices.supervisor, DEFAULT_SUPERVISOR_VOICE);
  assert.equal(relay.voices.customerTwo, DEFAULT_CUSTOMER_TWO_VOICE);
  assert.equal(relay.voices.customerThree, DEFAULT_CUSTOMER_THREE_VOICE);
  // No two characters share a voice by default.
  const defaults = [DEFAULT_CUSTOMER_VOICE, DEFAULT_SUPERVISOR_VOICE, DEFAULT_CUSTOMER_TWO_VOICE, DEFAULT_CUSTOMER_THREE_VOICE];
  assert.equal(new Set(defaults).size, defaults.length);
  const codes = [...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map((candidate) => candidate.code);
  assert.equal(new Set(codes).size, codes.length, "every candidate needs its own language code");
  assert.equal(CUSTOMER_CANDIDATES.length, 3);
  assert.equal(SUPERVISOR_CANDIDATES.length, 3);
});

test("documented voice values are accepted", () => {
  for (const value of [ID, `${ID}-flash_v2_5`, `${ID}-v4`, `${ID}-v4-0.35_0.8`, `${ID}-v4-1.0_0.35_0.8`, `${ID}-turbo_v2_5-0.7_0.0_1.0`, `${ID}-flash_v2_5-1.2_0.5_0.75`]) {
    const own = value.replace(ID, "zyxwvutsrq9876543210");
    assert.equal(loadConfig({ CR_VOICE_CUSTOMER: own }).relay.voices.customer, own);
    const other = value.replace(ID, "abcdefghij0123456789");
    assert.equal(loadConfig({ CR_VOICE_SUPERVISOR: other }).relay.voices.supervisor, other);
    assert.equal(loadConfig({ CR_VOICE_CUSTOMER_TWO: other }).relay.voices.customerTwo, other);
    assert.equal(loadConfig({ CR_VOICE_CUSTOMER_THREE: other }).relay.voices.customerThree, other);
  }
});

test("two characters with the same voice ID stop the startup", () => {
  assert.throws(() => loadConfig({ CR_VOICE_CUSTOMER: `${ID}-v4` }), /four different voice IDs/);
});

test("an invalid voice makes startup fail with a message that names the variable and does not quote the value", () => {
  const bad = [
    "short",
    "has space in it 21m00Tcm4Tlv",
    `${ID}-`,
    `${ID}-v4-0.35`,
    `${ID}-v4-0.5_0.35_0.8`,
    `${ID}-v4-1.0_1.5_0.8`,
    `${ID}-v4-0.35_0.8_0.1_0.2`,
    `${ID}-flash_v2_5-1.3_0.5_0.5`,
    `${ID}-flash_v2_5-0.6_0.5_0.5`,
    `${ID}-flash_v2_5-0.5_0.5`,
    `${ID}-flash_v2_5-1.0_2.0_0.5`,
    `${ID}-flash_v2_5-1.0_0.5_1.01`,
    `${ID}-flash_v2_5-1.0_0.555_0.5`,
    `${ID}-flash_v2_5-fast_0.5_0.5`,
    `${ID}-v4-0.5_0.5-extra`,
  ];
  for (const value of bad) {
    for (const name of ["CR_VOICE_CUSTOMER", "CR_VOICE_SUPERVISOR", "CR_VOICE_CUSTOMER_TWO", "CR_VOICE_CUSTOMER_THREE"]) {
      assert.throws(
        () => loadConfig({ [name]: value }),
        (/** @type {Error} */ error) => error.message.startsWith(`${name} is not a valid ElevenLabs voice: `) && !error.message.includes(value),
        value,
      );
    }
  }
  assert.throws(() => loadConfig({ VOICE_AUDITION: "yes" }), /VOICE_AUDITION must be 1/);
  assert.equal(loadConfig({ VOICE_AUDITION: "1" }).voiceAudition, true);
  assert.equal(loadConfig({ VOICE_AUDITION: "0" }).voiceAudition, false);
  assert.equal(loadConfig({}).voiceAudition, false);
});

test("the TwiML puts each character's voice on its language element", () => {
  const voices = { customer: `${ID}-v4`, supervisor: "Fahco4VZzobUeiPqni1S-flash_v2_5-1.0_0.5_0.75" };
  const { relay } = parseTwiml(relayTwiml("h.example.com", { audition: false, voices }));
  assert.deepEqual(relay?.languages, [
    { code: "en-GB", ttsProvider: "ElevenLabs", voice: voices.supervisor },
    { code: "en-US", ttsProvider: "ElevenLabs", voice: voices.customer },
    { code: "en-AU", ttsProvider: "ElevenLabs", voice: DEFAULT_CUSTOMER_TWO_VOICE },
    { code: "en-IN", ttsProvider: "ElevenLabs", voice: DEFAULT_CUSTOMER_THREE_VOICE },
  ]);
  const all = { ...voices, customerTwo: `${ID}-flash_v2_5`, customerThree: "XrExE9yKIg1WjnnlVkGX" };
  assert.deepEqual(
    parseTwiml(relayTwiml("h.example.com", { audition: false, voices: all })).relay?.languages.map((language) => language.voice),
    [all.supervisor, all.customer, all.customerTwo, all.customerThree],
  );
  assert.ok(relay?.welcomeGreeting);
  assert.doesNotMatch(relayTwiml("h.example.com", { audition: false, voices }), /interruptible/);
});

test("the audition TwiML has one language per candidate and no greeting", () => {
  const xml = relayTwiml("h.example.com", { audition: true });
  assert.doesNotMatch(xml, /welcomeGreeting/);
  const { relay } = parseTwiml(xml);
  const expected = [...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map(({ code, id }) => ({ code, ttsProvider: "ElevenLabs", voice: id }));
  assert.deepEqual(relay?.languages, expected);
  assert.match(xml, /interruptible="none"/, "talking must not cut the audition short");
});

test("the audition lines are plain speech: a spoken number, then the same sentence", () => {
  const lines = auditionLines();
  assert.equal(lines.length, 6);
  for (const [index, { token }] of lines.entries()) {
    assert.ok(token.endsWith(AUDITION_SENTENCE));
    assert.equal(token.split(". ")[0], `Voice ${["one", "two", "three", "four", "five", "six"][index]}`);
    assert.doesNotMatch(token, /\d/);
  }
});

test("in audition mode a call hears every candidate in order, then end, and no model request is made", async (t) => {
  const logged = captureLogs(t);
  const { client, requests } = fakeClaude([]);
  const limits = createLimits();
  limits.admit({ callSid: "CA0123456789abcdef", from: "+15550100" });
  const app = buildApp({ client, limits, voiceAudition: true, session: { closingDelayMs: () => 5 } });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  /** @type {Record<string, unknown>[]} */
  const received = [];
  const ended = new Promise((resolve) =>
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      received.push(message);
      if (message.type === "end") resolve(undefined);
    }),
  );
  socket.send(JSON.stringify({ type: "setup", callSid: "CA0123456789abcdef", from: "+15550100" }));
  await ended;

  const expected = auditionLines();
  assert.deepEqual(
    received.slice(0, -1),
    expected.map(({ lang, token }) => ({ type: "text", token, last: true, lang })),
  );
  assert.deepEqual(received.at(-1), { type: "end" });
  assert.equal(requests.length, 0, "no model request");
  const output = JSON.stringify(parseLogs(logged));
  assert.ok(!output.includes(AUDITION_SENTENCE) && !output.includes("+15550100"), "no spoken text or number in the logs");
});

test("in audition mode a call that was not admitted still gets nothing", async (t) => {
  captureLogs(t);
  const app = buildApp({ client: fakeClaude([]).client, limits: createLimits(), voiceAudition: true });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const socket = new WebSocket(`${address.replace("http", "ws")}/ws`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  /** @type {unknown[]} */
  const received = [];
  socket.on("message", (data) => received.push(data.toString()));
  socket.send(JSON.stringify({ type: "setup", callSid: "CAunknown0123456789" }));
  await once(socket, "close");
  assert.deepEqual(received, []);
});
