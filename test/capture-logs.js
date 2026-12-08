// @ts-check
import { setLogDestination } from "../src/log.js";

/**
 * Sends the server's log lines into an array for the length of one test. Nothing reaches standard output.
 * Every entry is one raw line as written (JSON text, no newline).
 *
 * @param {import("node:test").TestContext} t
 * @param {string} [level]
 * @returns {string[]}
 */
export function captureLogs(t, level) {
  /** @type {string[]} */
  const lines = [];
  setLogDestination(
    {
      write(chunk) {
        for (const line of String(chunk).split("\n")) if (line) lines.push(line);
      },
    },
    level,
  );
  t.after(() => setLogDestination());
  return lines;
}

/** @param {readonly string[]} lines @returns {Record<string, any>[]} */
export const parseLogs = (lines) => lines.map((line) => JSON.parse(line));
