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
  CUSTOMER_BAND_CODES,
  CUSTOMER_CANDIDATES,
  DEFAULT_CUSTOMER_THREE_VOICE,
  DEFAULT_CUSTOMER_TWO_VOICE,
  DEFAULT_CUSTOMER_VOICE,
  DEFAULT_SUPERVISOR_VOICE,
  DEFAULT_VOICE_BANDS,
  SUPERVISOR_CANDIDATES,
  auditionLanguages,
  auditionLines,
  bandCode,
  bandVoice,
  moodBand,
  parseVoice,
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

const ON = { ...DEFAULT_VOICE_BANDS, enabled: true };

test("the TwiML puts each character's voice on its language element (bands off, the default)", () => {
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

test("with the bands on, the TwiML gives each customer a heated, neutral and calm element", () => {
  const voices = { customer: `${ID}-v4`, supervisor: "Fahco4VZzobUeiPqni1S-flash_v2_5-1.0_0.5_0.75" };
  const { relay } = parseTwiml(relayTwiml("h.example.com", { audition: false, voices, voiceBands: ON }));
  const bands = (/** @type {string} */ code, /** @type {string} */ voice, /** @type {string} */ heated, /** @type {string} */ calm) => [
    { code, ttsProvider: "ElevenLabs", voice },
    { code: CUSTOMER_BAND_CODES[code]?.heated, ttsProvider: "ElevenLabs", voice: heated },
    { code: CUSTOMER_BAND_CODES[code]?.calm, ttsProvider: "ElevenLabs", voice: calm },
  ];
  assert.deepEqual(relay?.languages, [
    { code: "en-GB", ttsProvider: "ElevenLabs", voice: voices.supervisor },
    // v4: no speed in the band variants.
    ...bands("en-US", voices.customer, `${ID}-v4-0.3_0.75`, `${ID}-v4-0.7_0.75`),
    ...bands("en-AU", DEFAULT_CUSTOMER_TWO_VOICE, `${DEFAULT_CUSTOMER_TWO_VOICE}-1.1_0.3_0.75`, `${DEFAULT_CUSTOMER_TWO_VOICE}-0.95_0.7_0.75`),
    ...bands("en-IN", DEFAULT_CUSTOMER_THREE_VOICE, `${DEFAULT_CUSTOMER_THREE_VOICE}-1.1_0.3_0.75`, `${DEFAULT_CUSTOMER_THREE_VOICE}-0.95_0.7_0.75`),
  ]);
  const all = { ...voices, customerTwo: `${ID}-flash_v2_5`, customerThree: "XrExE9yKIg1WjnnlVkGX" };
  const voiceIds = parseTwiml(relayTwiml("h.example.com", { audition: false, voices: all, voiceBands: ON })).relay?.languages.map((language) => language.voice);
  assert.deepEqual(
    voiceIds?.filter((voice, index) => index % 3 === 1 || index === 0),
    [all.supervisor, all.customer, all.customerTwo, all.customerThree],
    "the neutral band of every customer is the configured voice as it is",
  );
});

test("the audition TwiML has one language per candidate and no greeting (bands off, the default)", () => {
  const xml = relayTwiml("h.example.com", { audition: true });
  assert.doesNotMatch(xml, /welcomeGreeting/);
  const { relay } = parseTwiml(xml);
  const expected = [...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map(({ code, id }) => ({ code, ttsProvider: "ElevenLabs", voice: id }));
  assert.deepEqual(relay?.languages, expected);
  assert.match(xml, /interruptible="none"/, "talking must not cut the audition short");
});

test("with the bands on, the audition TwiML adds Dana's heated and calm band", () => {
  const { relay } = parseTwiml(relayTwiml("h.example.com", { audition: true, voiceBands: ON }));
  const expected = [
    ...[...CUSTOMER_CANDIDATES, ...SUPERVISOR_CANDIDATES].map(({ code, id }) => ({ code, ttsProvider: "ElevenLabs", voice: id })),
    { code: "en-NZ", ttsProvider: "ElevenLabs", voice: `${DEFAULT_CUSTOMER_VOICE}-1.1_0.3_0.75` },
    { code: "en-ZA", ttsProvider: "ElevenLabs", voice: `${DEFAULT_CUSTOMER_VOICE}-0.95_0.7_0.75` },
  ];
  assert.deepEqual(relay?.languages, expected);
});

test("the audition lines are plain speech: a spoken number, then the same sentence", () => {
  const lines = auditionLines();
  assert.equal(lines.length, 6, "bands off: the six candidates only");
  for (const [index, { token }] of lines.entries()) {
    assert.ok(token.endsWith(AUDITION_SENTENCE));
    assert.equal(token.split(". ")[0], `Voice ${["one", "two", "three", "four", "five", "six"][index]}`);
    assert.doesNotMatch(token, /\d/);
  }
});

test("with the bands on, the audition lines add Dana's heated and calm band", () => {
  const lines = auditionLines(ON);
  assert.equal(lines.length, 8, "six candidates, then Dana's heated and calm band");
  const heads = ["Voice one", "Voice two", "Voice three", "Voice four", "Voice five", "Voice six", "Voice seven, Dana heated", "Voice eight, Dana calm"];
  for (const [index, { token }] of lines.entries()) {
    assert.ok(token.endsWith(AUDITION_SENTENCE));
    assert.equal(token.split(". ")[0], heads[index]);
    assert.doesNotMatch(token, /\d/);
  }
});

for (const [name, voiceBands] of /** @type {const} */ ([["bands off", undefined], ["bands on", ON]])) {
test(`in audition mode a call hears every candidate in order, then end, and no model request is made (${name})`, async (t) => {
  const logged = captureLogs(t);
  const { client, requests } = fakeClaude([]);
  const limits = createLimits();
  limits.admit({ callSid: "CA0123456789abcdef", from: "+15550100" });
  const app = buildApp({ client, limits, voiceAudition: true, session: { closingDelayMs: () => 5, ...(voiceBands ? { voiceBands } : {}) } });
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

  const expected = auditionLines(voiceBands);
  assert.equal(expected.length, voiceBands ? 8 : 6);
  assert.deepEqual(
    received.slice(0, -1),
    expected.map(({ lang, token }) => ({ type: "text", token, last: true, lang })),
  );
  assert.deepEqual(received.at(-1), { type: "end" });
  assert.equal(requests.length, 0, "no model request");
  const output = JSON.stringify(parseLogs(logged));
  assert.ok(!output.includes(AUDITION_SENTENCE) && !output.includes("+15550100"), "no spoken text or number in the logs");
});
}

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

test("the audition plays every customer band once, each with its own code", () => {
  const lines = auditionLines(ON);
  const codes = lines.map(({ lang }) => lang);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.includes(bandCode("en-US", "heated")) && codes.includes(bandCode("en-US", "calm")));
  const declared = new Set(auditionLanguages(DEFAULT_CUSTOMER_VOICE, ON).map(({ code }) => code));
  assert.ok(codes.every((code) => declared.has(code)), "every line has a declared language");
});

test("mood bands: the server's mood picks heated, neutral or calm, and always neutral while the bands are off", () => {
  assert.deepEqual([10, 7, 6, 4, 3, 0].map((mood) => moodBand(mood, ON)), ["heated", "heated", "neutral", "neutral", "calm", "calm"]);
  assert.equal(moodBand(5, { enabled: true, heatedFrom: 5, calmUntil: 1 }), "heated");
  assert.deepEqual([10, 5, 0].map((mood) => moodBand(mood)), ["neutral", "neutral", "neutral"]);
  assert.deepEqual([10, 5, 0].map((mood) => moodBand(mood, { ...ON, enabled: false })), ["neutral", "neutral", "neutral"]);
});

test("band voices keep the voice ID and model, change only the settings, and leave out speed for v3 and v4", () => {
  assert.equal(bandVoice(ID, "1.1_0.3_0.75"), `${ID}-1.1_0.3_0.75`);
  assert.equal(bandVoice(`${ID}-flash_v2_5-1.0_0.5_0.9`, "0.95_0.7_0.75"), `${ID}-flash_v2_5-0.95_0.7_0.75`);
  assert.equal(bandVoice(`${ID}-v4`, "1.1_0.3_0.75"), `${ID}-v4-0.3_0.75`);
  assert.equal(bandVoice(`${ID}-v3_conversational`, "0.95_0.7_0.75"), `${ID}-v3_conversational-0.7_0.75`);
});

test("the band codes are unique, differ from every neutral code and are each used once", () => {
  const all = Object.entries(CUSTOMER_BAND_CODES).flatMap(([code, { heated, calm }]) => [code, heated, calm]);
  assert.equal(new Set(all).size, all.length);
  const neutral = ["en-GB", "en-US", "en-AU", "en-IN"];
  const xml = relayTwiml("h.example.com", { audition: false, voiceBands: ON });
  const codes = parseTwiml(xml).relay?.languages.map((language) => language.code) ?? [];
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(neutral.every((code) => codes.includes(code)));
  for (const language of parseTwiml(xml).relay?.languages ?? []) assert.equal(parseVoice("voice", language.voice, ""), language.voice);
});

test("the voice bands are configurable and checked at startup", () => {
  assert.deepEqual(loadConfig({}).relay.voiceBands, { enabled: false, heatedFrom: 7, calmUntil: 3, heated: "1.1_0.3_0.75", calm: "0.95_0.7_0.75" });
  const custom = loadConfig({ CR_VOICE_BANDS: "on", CR_VOICE_HEATED_FROM_MOOD: "8", CR_VOICE_CALM_UNTIL_MOOD: "2", CR_VOICE_HEATED: "1.2_0.2_0.8", CR_VOICE_CALM: "0.8_0.9_0.8" });
  assert.deepEqual(custom.relay.voiceBands, { enabled: true, heatedFrom: 8, calmUntil: 2, heated: "1.2_0.2_0.8", calm: "0.8_0.9_0.8" });
  assert.equal(loadConfig({ CR_VOICE_BANDS: "off" }).relay.voiceBands.enabled, false);
  assert.equal(loadConfig({ CR_VOICE_BANDS: " " }).relay.voiceBands.enabled, false);
  for (const value of ["1", "true", "ON", "yes"]) {
    assert.throws(() => loadConfig({ CR_VOICE_BANDS: value }), /CR_VOICE_BANDS must be on or off/, value);
  }
  assert.throws(() => loadConfig({ CR_VOICE_HEATED: "1.1_0.3" }), /CR_VOICE_HEATED must be speed_stability_similarity/);
  assert.throws(() => loadConfig({ CR_VOICE_CALM: "0.5_0.7_0.75" }), /CR_VOICE_CALM is out of range/);
  assert.throws(() => loadConfig({ CR_VOICE_HEATED: "1.1_1.5_0.75" }), /CR_VOICE_HEATED is out of range/);
  assert.throws(() => loadConfig({ CR_VOICE_HEATED_FROM_MOOD: "11" }), /whole mood from 0 to 10/);
  assert.throws(() => loadConfig({ CR_VOICE_CALM_UNTIL_MOOD: "2.5" }), /whole mood from 0 to 10/);
  assert.throws(() => loadConfig({ CR_VOICE_HEATED_FROM_MOOD: "3", CR_VOICE_CALM_UNTIL_MOOD: "3" }), /must be lower than/);
});
