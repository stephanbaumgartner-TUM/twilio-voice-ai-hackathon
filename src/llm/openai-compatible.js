// @ts-check

// Adapter from the Anthropic-shaped client surface that `Conversation` uses to any OpenAI-compatible
// chat completions API (Gemini, OpenRouter, Groq, a local server, ...). Plain `fetch`, no SDK.
// Gemini reference: https://ai.google.dev/gemini-api/docs/openai
import { logEvent } from "../log.js";

/**
 * @typedef {object} Provider
 * @property {"primary" | "fallback"} label
 * @property {string} baseUrl
 * @property {string} apiKey
 * @property {string} [model] Overrides the model of the request.
 * @property {Record<string, unknown> | null} extra Provider-specific request fields; `null`: those of the request.
 */

/** Request fields the adapter translates itself. Everything else is passed on to the provider. */
const OWN_FIELDS = ["model", "max_tokens", "system", "messages", "tools"];

const STOP_REASONS = /** @type {Record<string, string>} */ ({
  stop: "end_turn",
  length: "max_tokens",
  content_filter: "refusal",
});

/** An error from the provider. Its message never contains the request, the response or the key. */
export class ModelProviderError extends Error {
  /**
   * @param {"primary" | "fallback"} provider
   * @param {string} message
   * @param {{ status?: number, code?: "network" | "timeout" | "protocol" }} [details]
   */
  constructor(provider, message, { status, code } = {}) {
    super(message);
    this.name = "ModelProviderError";
    this.provider = provider;
    this.status = status;
    this.code = code;
  }
}

/** Same name as the Anthropic SDK's error, so `Conversation` and the logs treat both alike. */
class UserAbortError extends Error {
  constructor() {
    super("Request was aborted.");
    this.name = "APIUserAbortError";
  }
}

/**
 * @param {object} options
 * @param {string} options.baseUrl For example `https://generativelanguage.googleapis.com/v1beta/openai/`.
 * @param {string} options.apiKey
 * @param {string} [options.model] Model for every request. Omitted: the model of the request is used.
 * @param {{ baseUrl: string, apiKey: string, model?: string, requestOptions?: Record<string, unknown> }} [options.fallback]
 *   Second provider, tried once when the first one is rate-limited, broken, unreachable or silent before it
 *   said anything. Only its own `requestOptions` are sent to it, never those of the first provider.
 * @param {number} [options.timeoutMs] How long one provider may send nothing: from the request to the first
 *   data line of the reply and then between any two. A stream that keeps sending data is never cut off;
 *   keep-alive comments do not count.
 * @param {typeof fetch} [options.fetch] For tests.
 * @returns {import("./types.js").ModelClient}
 */
export function createOpenAiCompatibleClient({
  baseUrl,
  apiKey,
  model,
  fallback,
  timeoutMs = 8000,
  fetch: fetchImpl = globalThis.fetch,
}) {
  /** @type {Provider} */
  const primary = { label: "primary", baseUrl, apiKey, model, extra: null };
  /** @type {Provider | null} */
  const second = fallback
    ? { label: "fallback", baseUrl: fallback.baseUrl, apiKey: fallback.apiKey, model: fallback.model, extra: fallback.requestOptions ?? {} }
    : null;
  return {
    messages: {
      stream: (params) => startStream(translateRequest(params), primary, second, timeoutMs, fetchImpl),
    },
  };
}

/**
 * @typedef {object} OpenAiRequest
 * @property {string} model
 * @property {{ role: string, content: string }[]} messages
 * @property {number | undefined} maxTokens
 * @property {Record<string, unknown>} extra Provider-specific fields, passed on unchanged.
 */

/**
 * Throws for everything this adapter cannot express, before any request is sent.
 *
 * @param {import("@anthropic-ai/sdk").Anthropic.MessageStreamParams} params
 * @returns {OpenAiRequest}
 */
function translateRequest(params) {
  const { model, max_tokens: maxTokens, system, messages, tools } = params;
  if (Array.isArray(tools) && tools.length > 0) {
    throw new Error("The OpenAI-compatible adapter does not support tools");
  }
  /** @type {{ role: string, content: string }[]} */
  const translated = [];
  if (system !== undefined) translated.push({ role: "system", content: textOf(system, "system prompt") });
  for (const message of messages) {
    translated.push({ role: message.role, content: textOf(message.content, `${message.role} message`) });
  }
  const extra = Object.fromEntries(Object.entries(params).filter(([key]) => !OWN_FIELDS.includes(key)));
  return { model, messages: translated, maxTokens, extra };
}

/**
 * Asks for token counts at the end of the stream, which the logs report per reply. A provider that rejects
 * the field is told otherwise with `"stream_options": null` in its request options: `null` leaves it out.
 *
 * @param {Record<string, unknown>} extra
 */
function withUsage(extra) {
  const { stream_options: streamOptions = { include_usage: true }, ...rest } = extra;
  return streamOptions === null ? rest : { ...rest, stream_options: streamOptions };
}

/**
 * @param {string | readonly { type: string, text?: string }[]} content
 * @param {string} what
 */
function textOf(content, what) {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text" && typeof block.text === "string") return block.text;
      throw new Error(`The OpenAI-compatible adapter only supports text, but the ${what} has a "${block.type}" block`);
    })
    .join("\n");
}

/**
 * @param {OpenAiRequest} request
 * @param {Provider} primary
 * @param {Provider | null} fallback
 * @param {number} timeoutMs
 * @param {typeof fetch} fetchImpl
 * @returns {import("./types.js").ModelStream}
 */
function startStream(request, primary, fallback, timeoutMs, fetchImpl) {
  /** @type {((delta: string) => void)[]} */
  const listeners = [];
  /** Errors thrown by `on("text")` listeners belong to the caller, not to the provider. */
  const listenerErrors = new WeakSet();
  /** @type {AbortController | null} */
  let controller = null;
  let aborted = false;
  let text = "";
  /** Token counts of the provider that answered, when it reports them. @type {import("./types.js").ModelMessage["usage"]} */
  let usage;

  /** @param {string} delta */
  const emit = (delta) => {
    if (aborted || !delta) return;
    text += delta;
    for (const listener of listeners) {
      try {
        listener(delta);
      } catch (error) {
        if (error !== null && typeof error === "object") listenerErrors.add(error);
        throw error;
      }
    }
  };

  /**
   * @param {Provider} provider
   * @returns {Promise<string | null>} The `finish_reason` of the reply.
   */
  async function attempt(provider) {
    if (aborted) throw new UserAbortError();
    const attemptController = new AbortController();
    controller = attemptController;
    let timedOut = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    // An idle timer: it runs from the request on and starts over with every data line of the reply.
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        attemptController.abort();
      }, timeoutMs);
    };
    arm();
    try {
      return await exchange(provider, attemptController, arm, () => timedOut);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {Provider} provider
   * @param {AbortController} attemptController
   * @param {() => void} arm Restarts the idle timer.
   * @param {() => boolean} timedOut
   * @returns {Promise<string | null>}
   */
  async function exchange(provider, attemptController, arm, timedOut) {
    const { label } = provider;
    /** @type {Response} */
    let response;
    try {
      response = await fetchImpl(`${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${provider.apiKey}` },
        body: JSON.stringify({
          ...withUsage(provider.extra ?? request.extra),
          model: provider.model ?? request.model,
          messages: request.messages,
          ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
          stream: true,
        }),
        signal: attemptController.signal,
      });
    } catch {
      // The original error can name the URL; only its kind is kept.
      if (aborted) throw new UserAbortError();
      throw new ModelProviderError(
        label,
        timedOut() ? `Model provider ${label} did not answer in time` : `Model provider ${label} is unreachable`,
        { code: timedOut() ? "timeout" : "network" },
      );
    }

    stream.responseHeaders = response.headers;
    stream.servedBy = label;
    if (!response.ok || !response.body) {
      // The body is never read: it can quote the request.
      await response.body?.cancel().catch(() => {});
      throw new ModelProviderError(label, `Model provider ${label} answered with status ${response.status}`, {
        status: response.ok ? undefined : response.status,
        code: response.ok ? "protocol" : undefined,
      });
    }
    if (!/^text\/event-stream\s*(;|$)/i.test(response.headers.get("content-type") ?? "")) {
      // An error or a complete answer as JSON, or a proxy's page. Never read: it can quote the request.
      await response.body.cancel().catch(() => {});
      throw new ModelProviderError(label, `Model provider ${label} answered without an event stream`, { code: "protocol" });
    }

    /** @type {string | null} */
    let finishReason = null;
    let done = false;
    usage = undefined;
    try {
      for await (const data of sseData(response.body, arm)) {
        if (aborted) throw new UserAbortError();
        if (data === "[DONE]") {
          done = true;
          break;
        }
        /** @type {any} */
        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue; // Not interpretable; whether the reply is usable shows in the chunks that follow.
        }
        if (chunk?.error) {
          const status = Number(chunk.error.code);
          // Without an HTTP status as its code the kind is unknown, which another provider may fix.
          throw new ModelProviderError(label, `Model provider ${label} sent an error`, Number.isInteger(status) && status >= 100
            ? { status }
            : { code: "protocol" });
        }
        const { prompt_tokens: input, completion_tokens: output } = chunk?.usage ?? {};
        if (Number.isFinite(input) && Number.isFinite(output)) usage = { input_tokens: input, output_tokens: output };
        // Only the first choice is read. Usage chunks have no choices.
        const choice = Array.isArray(chunk?.choices)
          ? chunk.choices.find((/** @type {any} */ candidate) => candidate?.index === undefined || candidate.index === 0)
          : undefined;
        if (!choice) continue;
        if (typeof choice.delta?.content === "string") emit(choice.delta.content);
        if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
      }
    } catch (error) {
      if (aborted) throw new UserAbortError();
      if (error instanceof ModelProviderError) throw error;
      if (error !== null && typeof error === "object" && listenerErrors.has(error)) throw error;
      if (timedOut()) {
        throw new ModelProviderError(label, `Model provider ${label} stopped sending in time`, { code: "timeout" });
      }
      throw new ModelProviderError(label, `Model provider ${label} stream failed`, { code: "network" });
    }
    if (!done && finishReason === null) {
      // Cut off in the middle: what was said so far is not a finished reply.
      throw new ModelProviderError(label, `Model provider ${label} ended the stream early`, { code: "protocol" });
    }
    return finishReason;
  }

  async function run() {
    /** @type {string | null} */
    let finishReason;
    try {
      finishReason = await attempt(primary);
    } catch (error) {
      if (aborted) throw new UserAbortError();
      // After the first spoken word there is no switching: the caller has heard the first provider.
      if (!fallback || text.trim() || !(error instanceof ModelProviderError) || !canFallBack(error)) throw error;
      logEvent("model_fallback", { reason: describe(error) }, "warn");
      finishReason = await attempt(fallback);
    }
    return {
      role: /** @type {const} */ ("assistant"),
      content: text ? [{ type: /** @type {const} */ ("text"), text }] : [],
      stop_reason: STOP_REASONS[finishReason ?? ""] ?? "end_turn",
      ...(usage ? { usage } : {}),
    };
  }

  /** @type {import("./types.js").ModelStream} */
  const stream = {
    responseHeaders: null,
    on(event, listener) {
      if (event === "text") listeners.push(listener);
      return stream;
    },
    abort() {
      aborted = true;
      controller?.abort();
    },
    finalMessage: () => done,
  };
  const done = run();
  // Nobody may be waiting yet when the request fails or is aborted, and an unhandled rejection kills the server.
  done.catch(() => {});
  return stream;
}

/**
 * Only failures that another provider can fix: rate limits, server errors, no connection.
 * Other 4xx answers are configuration errors and must surface.
 *
 * @param {ModelProviderError} error
 */
function canFallBack({ status, code }) {
  if (status !== undefined) return status === 429 || status >= 500;
  return code === "network" || code === "timeout" || code === "protocol";
}

/** @param {ModelProviderError} error */
function describe({ status, code }) {
  return status !== undefined ? `status ${status}` : (code ?? "error");
}

/**
 * The `data` field of every server-sent event of a response, in order.
 * Handles lines split across chunks (also inside a multi-byte character),
 * `\n`, `\r\n` and `\r` line endings, comments and a missing final blank line.
 *
 * @param {ReadableStream<Uint8Array>} body
 * @param {() => void} [onData] Called for every `data` line. Comments are not data: a provider that only sends
 *   keep-alive comments is as silent for the caller as one that sends nothing.
 */
async function* sseData(body, onData) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  /** @type {string[]} */
  let data = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      while (true) {
        const end = buffer.search(/[\r\n]/);
        if (end === -1) break;
        // A trailing \r may be the first half of \r\n: wait for the next chunk.
        if (buffer[end] === "\r" && end === buffer.length - 1 && !done) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(buffer.startsWith("\r\n", end) ? end + 2 : end + 1);
        if (line === "") {
          if (data.length > 0) yield data.join("\n");
          data = [];
        } else if (line.startsWith("data:")) {
          onData?.();
          data.push(line.slice(line[5] === " " ? 6 : 5));
        }
        // Comments (":") and other fields (event, id, retry) are of no interest.
      }

      if (done) {
        if (buffer.startsWith("data:")) data.push(buffer.slice(buffer[5] === " " ? 6 : 5));
        if (data.length > 0) yield data.join("\n");
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
