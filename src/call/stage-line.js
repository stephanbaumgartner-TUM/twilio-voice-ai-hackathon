// @ts-check
import { MODEL_SIGNAL_NAMES, STAGE_LINE_PATTERN } from "./signals.js";

// A filter for the customer's token stream. The reply may begin with a stage line such as
// `[signals: apology, restated_problem]`. The filter holds that line back, reports the signals once,
// and passes only the spoken text on.
//
// Decisions:
// - Leading whitespace is skipped before the filter decides what the reply begins with.
// - While the start of the reply could still become `[signals:`, tokens are held back.
//   As soon as it cannot (`[sighs]`, `Hello`, ...), everything is spoken as it is. Audio tags are kept.
// - A reply that starts with `[signals:` is a stage line attempt and is never spoken. It ends at the
//   first `]`. If a newline comes first, or the text before `]` is not valid, the attempt is malformed:
//   it counts as no signals, and the text after the `]` (or after the newline) is spoken.
// - If no end shows up within MAX_STAGE_LINE_LENGTH characters, the held text is dropped, no signals
//   count, and the rest of the reply is spoken.
// - A stream that ends while the stage line is still open counts as no signals and speaks nothing.
// - The start of an opening followed by a line break (`[sig` and a new line) is dropped like a malformed stage line.
// - Signal names that are not model signals are dropped, and a name is reported once per reply.
// - `onSignals` is called exactly once per reply: with the signals as soon as the stage line is
//   decided, or with an empty list when the reply has none.

const OPENING = "[signals:";

/** More than this many characters without an end: not a stage line. */
export const MAX_STAGE_LINE_LENGTH = 200;

/**
 * Parses a stage line such as `[signals: apology, rude]`.
 * Unknown names are dropped, duplicates collapse, `none` and malformed lines give no signals.
 * @param {string} line
 * @returns {import("./signals.js").ModelSignal[]}
 */
export function parseStageLine(line) {
  const match = STAGE_LINE_PATTERN.exec(line.trim());
  if (!match || match[1] === "none") return [];
  const names = new Set(match[1].split(", "));
  return MODEL_SIGNAL_NAMES.filter((name) => names.has(name));
}

/**
 * @param {object} options
 * @param {(signals: import("./signals.js").ModelSignal[], wellFormed: boolean) => void} options.onSignals
 *   `wellFormed`: the reply had a valid stage line, so an empty list means the model said `none` (or named only
 *   signals that do not exist), not that the line was missing, broken or cut off.
 *   Called once per reply, as soon as the signals are known.
 * @param {(token: string, last: boolean) => void} options.say Receives only spoken text.
 *   Same shape as the `say` of `Conversation`; `last` is true exactly once, from `end()`.
 */
export function createStageLineFilter({ onSignals, say }) {
  /** @type {"start" | "stage" | "after" | "text" | "done"} */
  let state = "start";
  let held = "";
  let reported = false;

  /** @param {import("./signals.js").ModelSignal[]} signals @param {boolean} [wellFormed] */
  const report = (signals, wellFormed = false) => {
    if (reported) return;
    reported = true;
    onSignals(signals, wellFormed);
  };

  /** @param {string} text */
  const speak = (text) => {
    if (text) say(text, false);
  };

  /** @param {string} token */
  function push(token) {
    if (state === "done") return;
    if (state === "text") {
      speak(token);
      return;
    }
    if (state === "after") {
      // whitespace between the stage line and the spoken text is not spoken, however it is split
      const rest = token.replace(/^\s+/, "");
      if (rest) state = "text";
      speak(rest);
      return;
    }
    held += token;
    if (state === "start") {
      held = held.replace(/^\s+/, "");
      if (!held) return;
      // A line break after the start of an opening (`[sig`, then a new line) ends a stage line that never got going.
      const lineEnd = held.indexOf("\n");
      if (lineEnd > 0 && OPENING.startsWith(held.slice(0, lineEnd))) {
        report([]);
        const rest = held.slice(lineEnd + 1).replace(/^\s+/, "");
        held = "";
        state = rest ? "text" : "after";
        speak(rest);
        return;
      }
      if (OPENING.startsWith(held)) return; // could still become a stage line
      if (!held.startsWith(OPENING)) {
        state = "text";
        report([]);
        speak(held);
        held = "";
        return;
      }
      state = "stage";
    }
    const end = held.search(/[\]\n]/);
    if (end === -1) {
      if (held.length > MAX_STAGE_LINE_LENGTH) {
        report([]);
        state = "text";
        held = "";
      }
      return;
    }
    const wellFormed = held[end] === "]";
    report(wellFormed ? parseStageLine(held.slice(0, end + 1)) : [], wellFormed && STAGE_LINE_PATTERN.test(held.slice(0, end + 1).trim()));
    const rest = held.slice(end + 1).replace(/^\s+/, "");
    state = rest ? "text" : "after";
    held = "";
    speak(rest);
  }

  function end() {
    if (state === "done") return;
    report([]);
    state = "done";
    held = "";
    say("", true);
  }

  return {
    push,
    end,
    /** Drop-in for the `say` of a `Conversation`. @param {string} token @param {boolean} last */
    say(token, last) {
      push(token);
      if (last) end();
    },
  };
}

/**
 * The part of a whole reply that the filter lets through: what the caller hears.
 * @param {string} text
 */
export function spokenPart(text) {
  let spoken = "";
  const filter = createStageLineFilter({
    onSignals: () => {},
    say: (token) => {
      spoken += token;
    },
  });
  filter.say(text, true);
  return spoken;
}
