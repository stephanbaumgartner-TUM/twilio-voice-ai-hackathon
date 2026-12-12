// @ts-check
// eslint-disable-next-line no-unused-vars -- only used in JSDoc types
import Anthropic from "@anthropic-ai/sdk";
import { logError } from "./log.js";
import { RESERVED_REQUEST_FIELDS } from "./settings.js";

/**
 * One reply to the caller, from their prompt to the last spoken token.
 *
 * @typedef {object} Turn
 * @property {boolean} aborted
 * @property {{ abort(): void } | null} stream Set while the model is generating.
 * @property {string} text What has been sent to the caller for the message being generated.
 */

/**
 * The conversation of one phone call with Claude.
 *
 * Knows nothing about Twilio: the caller's words come in through `respond()` and
 * `interrupt()`, and everything to be spoken goes out through `say`.
 *
 * The history is kept append-only. The only edit is cutting the newest reply
 * down to what the caller heard when they interrupt. Editing older messages
 * would invalidate the thinking blocks that follow them.
 */
export class Conversation {
  /** @type {Anthropic.MessageParam[]} */
  messages = [];

  #client;
  #say;
  #call;
  #runTool;
  #system;
  #tools;
  #model;
  #maxTokens;
  #requestOptions;
  #lines;
  #onUsage;
  /** @type {(text: string) => string} */
  #spokenText;
  #seedLength = 0;
  /** @type {Turn | null} */
  #turn = null;
  /** Prompts that arrived while the previous turn was still winding down. @type {string[]} */
  #pending = [];
  /** @type {Promise<void>} */
  #settled = Promise.resolve();

  /**
   * @param {object} options
   * @param {(token: string, last: boolean) => void} options.say Speaks a token. `last` ends the reply.
   * @param {import("./llm/types.js").ModelClient} options.client
   * @param {string} options.system System prompt, frozen for the life of the conversation.
   * @param {string} options.model
   * @param {number} options.maxTokens
   * @param {{ error: string, noAnswer: string }} options.lines Fixed sentences spoken when the
   *   model request fails (`error`) or the model declines or says nothing (`noAnswer`).
   * @param {Anthropic.Tool[]} [options.tools] Omitted or empty: the request has no `tools` field.
   * @param {(name: string, input: unknown, call: import("./tools/index.js").CallInfo) =>
   *   Promise<{ content: string, is_error?: true }>} [options.runTool] Required when `tools` is not empty.
   * @param {Record<string, unknown>} [options.requestOptions] Extra request fields that only the
   *   model provider understands, sent with every request. It cannot set the fields this class owns.
   * @param {{ role: "user" | "assistant", content: string }[]} [options.seed] Messages the history
   *   starts with, for example a character's opening line. They are given facts: an interruption never edits them.
   * @param {import("./tools/index.js").CallInfo} [options.call]
   * @param {(usage: { inputTokens: number, outputTokens: number }) => void} [options.onUsage] Token counts of
   *   every finished model request, for the logs. Providers that report none never call it.
   * @param {(text: string) => string} [options.spokenText] The part of a reply the caller hears, when `say` holds
   *   something back (the customer's stage line). A reply whose spoken part is empty gets the `noAnswer` line, so the
   *   caller never waits for words that will not come. Default: the whole reply.
   */
  constructor({
    say,
    client,
    system,
    model,
    maxTokens,
    lines,
    tools = [],
    runTool,
    requestOptions = {},
    seed = [],
    call = {},
    onUsage = () => {},
    spokenText = (text) => text,
  }) {
    if (typeof system !== "string" || !system) throw new Error("Conversation needs a system prompt");
    if (typeof model !== "string" || !model) throw new Error("Conversation needs a model");
    if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
      throw new Error("Conversation needs a positive whole number as maxTokens");
    }
    if (!isSpokenLine(lines?.error) || !isSpokenLine(lines?.noAnswer)) {
      throw new Error("Conversation needs the spoken lines `error` and `noAnswer`");
    }
    if (!Array.isArray(tools)) throw new Error("tools must be an array");
    if (tools.length > 0 && !runTool) throw new Error("Conversation needs runTool when it has tools");
    const reserved = RESERVED_REQUEST_FIELDS.filter((field) => field in requestOptions);
    if (reserved.length > 0) {
      throw new Error(`requestOptions must not set ${reserved.join(", ")}`);
    }
    validateSeed(seed);

    this.#say = say;
    this.#client = client;
    this.#call = call;
    this.#system = system;
    this.#tools = tools;
    // Without tools the model has nothing to call. Should a provider answer with a tool call anyway,
    // it gets an error result, which keeps the history valid.
    this.#runTool = runTool ?? (async (name) => ({ content: `Unknown tool: ${name}`, is_error: true }));
    this.#model = model;
    this.#maxTokens = maxTokens;
    this.#requestOptions = requestOptions;
    this.#lines = lines;
    this.#onUsage = onUsage;
    this.#spokenText = spokenText;
    this.messages = seed.map(({ role, content }) => ({ role, content }));
    this.#seedLength = seed.length;
  }

  /**
   * A new conversation that starts from a copy of an earlier history prefix, for example to replay one moment of a
   * call (the rewind). The messages are deep-copied as they are (content may be strings or content blocks) and count
   * as given facts, like a seed: an interruption never edits them. The original conversation is never touched, and
   * the copy gets the system prompt, model settings and tools that `options` name.
   *
   * @param {Anthropic.MessageParam[]} history Must start with "user", alternate and end with "assistant".
   * @param {ConstructorParameters<typeof Conversation>[0]} options Same as the constructor's, without `seed`.
   */
  static fromHistory(history, options) {
    if (!Array.isArray(history) || history.length === 0) throw new Error("history must be a non-empty array of messages");
    history.forEach((message, index) => {
      const expected = index % 2 === 0 ? "user" : "assistant";
      if (message?.role !== expected) {
        throw new Error(`history message ${index} must have role "${expected}": it must start with "user" and alternate`);
      }
    });
    if (history.length % 2 !== 0) throw new Error("history must end with an assistant message");
    const conversation = new Conversation({ ...options, seed: [] });
    conversation.messages = structuredClone(history);
    conversation.#seedLength = history.length;
    return conversation;
  }

  /**
   * The caller finished saying something. Resolves when the reply is complete
   * or has been cut short by a newer prompt or an interruption.
   *
   * @param {string} userText
   */
  respond(userText) {
    this.#abortTurn();
    this.#pending.push(userText);
    // Nobody awaits this during a call, so a rejection here would take the whole server down.
    this.#settled = this.#settled
      .then(() => this.#runPending())
      .catch((error) => logError("turn", error));
    return this.#settled;
  }

  /**
   * The caller started talking over the reply.
   *
   * @param {string} heard The part of the reply that was played before the caller cut in.
   */
  interrupt(heard) {
    if (this.#abortTurn(heard)) return;

    // The reply was fully generated but still playing: keep only what was heard.
    if (this.messages.length <= this.#seedLength) return;
    const last = this.messages.at(-1);
    if (last?.role !== "assistant") return;
    const full = textOf(last.content);
    const kept = cutAfter(full, heard);
    if (kept === full) return;
    this.messages.pop();
    this.#pushAssistantText(kept);
  }

  /** The call ended. */
  close() {
    this.#pending.length = 0;
    this.#abortTurn();
  }

  async #runPending() {
    if (this.#pending.length === 0) return;
    this.#pushUserText(this.#pending.splice(0).join(" "));

    /** @type {Turn} */
    const turn = { aborted: false, stream: null, text: "" };
    this.#turn = turn;
    try {
      await this.#generate(turn);
    } catch (error) {
      if (turn.aborted) return;
      logError("model_request", error);
      this.#speakLine(turn, this.#lines.error);
      this.#pushAssistantText(turn.text);
    } finally {
      if (!turn.aborted) {
        this.#turn = null;
        this.#say("", true);
      }
    }
  }

  /**
   * Streams the reply and runs tool calls until the model is done talking.
   *
   * @param {Turn} turn
   */
  async #generate(turn) {
    while (true) {
      // Text before a tool call and the text after it are separate messages, spoken as one reply.
      let separator = turn.text && !/\s$/.test(turn.text) ? " " : "";
      turn.text = "";
      const stream = this.#client.messages.stream({
        ...this.#requestOptions,
        model: this.#model,
        max_tokens: this.#maxTokens,
        system: this.#system,
        ...(this.#tools.length > 0 ? { tools: this.#tools } : {}),
        messages: this.messages,
      });
      turn.stream = stream;
      stream.on("text", (delta) => {
        if (turn.aborted) return;
        turn.text += delta;
        this.#say(separator + delta, false);
        separator = "";
      });
      const message = await stream.finalMessage();
      turn.stream = null;
      const usage = message.usage;
      if (usage && Number.isFinite(usage.input_tokens) && Number.isFinite(usage.output_tokens)) {
        try {
          this.#onUsage({ inputTokens: usage.input_tokens, outputTokens: usage.output_tokens });
        } catch {
          // Token counts are only for the logs; they must never disturb the history.
        }
      }
      if (turn.aborted) return;

      const toolUses = message.content.filter((block) => block.type === "tool_use");
      if (message.stop_reason !== "tool_use" || toolUses.length === 0) {
        this.#recordFinalMessage(turn, message);
        return;
      }

      this.messages.push({ role: "assistant", content: message.content });
      /** @type {Anthropic.ToolResultBlockParam[]} */
      const results = await Promise.all(
        toolUses.map(async (toolUse) => ({
          type: "tool_result",
          tool_use_id: toolUse.id,
          ...(await this.#runTool(toolUse.name, toolUse.input, this.#call)),
        })),
      );
      // Recorded even when the caller has moved on: a tool call without its result is an invalid history.
      this.messages.push({ role: "user", content: results });
      if (turn.aborted) return;
    }
  }

  /**
   * @param {Turn} turn
   * @param {import("./llm/types.js").ModelMessage} message
   */
  #recordFinalMessage(turn, message) {
    if (message.stop_reason === "refusal" || !this.#spokenText(turn.text).trim()) {
      this.#speakLine(turn, this.#lines.noAnswer);
      this.#pushAssistantText(turn.text);
    } else if (message.content.some((block) => block.type === "tool_use")) {
      // Cut off by max_tokens in the middle of a tool call. Keep the spoken text only.
      this.#pushAssistantText(turn.text);
    } else {
      this.messages.push({ role: "assistant", content: message.content });
    }
  }

  /**
   * Stops the running turn, if any.
   *
   * @param {string} [heard] What the caller heard of the reply. Omitted: everything sent so far.
   * @returns {boolean} Whether a turn was running.
   */
  #abortTurn(heard) {
    const turn = this.#turn;
    if (!turn) return false;
    turn.aborted = true;
    this.#turn = null;
    if (turn.stream) {
      turn.stream.abort();
      this.#pushAssistantText(heard === undefined ? turn.text : cutAfter(turn.text, heard));
    }
    // Otherwise tools are running: #generate records their results and then stops.
    this.#say("", true);
    return true;
  }

  /**
   * Speaks a fixed line after whatever the model already said in this turn.
   *
   * @param {Turn} turn
   * @param {string} line
   */
  #speakLine(turn, line) {
    // After text the caller did not hear (a stage line, also an unfinished one), a line break starts the fixed line,
    // so it is never taken for part of what was held back.
    const separator = !turn.text ? "" : this.#spokenText(turn.text).trim() ? " " : "\n";
    const token = `${separator}${line}`;
    turn.text += token;
    this.#say(token, false);
  }

  /** @param {string} text */
  #pushAssistantText(text) {
    if (text.trim()) this.messages.push({ role: "assistant", content: text });
  }

  /** @param {string} text */
  #pushUserText(text) {
    const last = this.messages.at(-1);
    if (last?.role !== "user") {
      this.messages.push({ role: "user", content: text });
      return;
    }
    // Roles must alternate, so a prompt that follows tool results or an
    // unanswered prompt joins that user message.
    const blocks =
      typeof last.content === "string"
        ? [{ type: /** @type {const} */ ("text"), text: last.content }]
        : last.content;
    this.messages[this.messages.length - 1] = {
      role: "user",
      content: [...blocks, { type: "text", text }],
    };
  }
}

/** @param {unknown} line */
function isSpokenLine(line) {
  return typeof line === "string" && line.trim() !== "";
}

/**
 * @param {{ role: string, content: unknown }[]} seed
 */
function validateSeed(seed) {
  if (!Array.isArray(seed)) throw new Error("seed must be an array of messages");
  seed.forEach((message, index) => {
    const expected = index % 2 === 0 ? "user" : "assistant";
    if (message?.role !== expected) {
      throw new Error(`seed message ${index} must have role "${expected}": it must start with "user" and alternate`);
    }
    if (typeof message.content !== "string" || !message.content.trim()) {
      throw new Error(`seed message ${index} must have non-empty string content`);
    }
  });
}

/**
 * @param {Anthropic.MessageParam["content"]} content
 */
function textOf(content) {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/**
 * Cuts `text` right after `heard`. Returns `text` unchanged when `heard` is not
 * part of it, because then there is no telling where the caller stopped listening.
 *
 * @param {string} text
 * @param {string} heard
 */
function cutAfter(text, heard) {
  const index = text.indexOf(heard);
  return index === -1 ? text : text.slice(0, index + heard.length);
}
