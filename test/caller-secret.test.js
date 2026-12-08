// @ts-check
// Its own file: the random secret is created once per process, so the warning can only be observed
// by the first caller key of a process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { callerKey } from "../src/log.js";
import { captureLogs, parseLogs } from "./capture-logs.js";

const PHONE = "+15555550142";
const OTHER_PHONE = "+14155550123";

test("without CALLER_HASH_SECRET callerKey uses a random secret and warns exactly once", (t) => {
  const logged = captureLogs(t);
  const one = callerKey(PHONE, "");
  const two = callerKey(PHONE, "");
  const other = callerKey(OTHER_PHONE, "");
  assert.equal(one, two, "the random secret stays the same until restart");
  assert.notEqual(one, other);
  assert.notEqual(one, callerKey(PHONE, "a-real-secret"));
  const warnings = parseLogs(logged).filter((e) => e.level === "warn" && e.event === "config_warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].reason, /CALLER_HASH_SECRET/);
  // A configured secret never warns.
  callerKey(PHONE, "a-real-secret");
  assert.equal(parseLogs(logged).length, 1);
});
