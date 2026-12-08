// @ts-check

// A client for any OpenAI-compatible chat completions API (for example the free tier of the Gemini API),
// shaped like the part of the Anthropic SDK that `Conversation` uses: `messages.stream(params)` with
// `on("text")`, `abort()` and `finalMessage()`. Characters have no tools, so tool calls are not mapped.

export const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const sleep = (/** @type {number} */ ms, /** @type {AbortSignal | undefined} */ signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Request was aborted."));
      },
      { once: true },
    );
  });

/** @param {unknown} content A string or an array of content blocks. */
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block && typeof block.text === "string" ? block.text : "")).join("");
}

/**
 * Turns the fields of an Anthropic-style request into a chat completions body.
 *
 * @param {{ model: string, max_tokens?: number, system?: unknown, messages: { role: string, content: unknown }[] }} params
 * @param {Record<string, unknown>} extra Provider fields sent with every request, such as `reasoning_effort`.
 */
export function toChatBody(params, extra = {}) {
  const system = textOf(params.system);
  return {
    ...extra,
    model: params.model,
    stream: true,
    stream_options: { include_usage: true },
    ...(params.max_tokens ? { max_tokens: params.max_tokens } : {}),
    messages: [
      ...(system ? [{ role: "system", content: system }] : []),
      ...params.messages.map(({ role, content }) => ({ role, content: textOf(content) })),
    ],
  };
}

/** How long to wait before a retry, from the response or a growing default. @param {Response} response @param {number} attempt */
async function retryDelayMs(response, attempt) {
  const header = Number(response.headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return header * 1000;
  const body = await response.text().catch(() => "");
  const match = /"retryDelay":\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  if (match) return Number(match[1]) * 1000 + 500;
  return Math.min(60_000, 5000 * 2 ** attempt);
}

/**
 * @typedef {object} ClientOptions
 * @property {string} apiKey
 * @property {string} [baseUrl] Without a trailing slash. Default: the Gemini API's OpenAI-compatible endpoint.
 * @property {Record<string, unknown>} [extraBody] Sent with every request.
 * @property {number} [minIntervalMs] At least this long between the starts of two requests, to stay under a
 *   requests-per-minute limit. 0: no spacing.
 * @property {number} [retryBudgetMs] How long rate-limit (429) and overload (503) answers may be retried before the
 *   request fails. 0: no retries, which is right on a phone call, where waiting is worse than the fallback line.
 * @property {(sample: { firstTokenMs: number | null, totalMs: number }) => void} [onTiming] Per request, measured
 *   from the moment it was sent (after any spacing or retry wait) to the first text and to the end.
 * @property {typeof fetch} [fetchImpl]
 */

/** @param {ClientOptions} options */
export function createOpenAiCompatibleClient({
  apiKey,
  baseUrl = GEMINI_OPENAI_BASE_URL,
  extraBody = {},
  minIntervalMs = 0,
  retryBudgetMs = 0,
  onTiming,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error("The model client needs an API key (LLM_API_KEY).");
  let nextStartAt = 0;
  const requests = { count: 0, retries: 0 };

  /** Waits for the next free slot. Slots are handed out in call order. @param {AbortSignal} signal */
  async function slot(signal) {
    const now = Date.now();
    const at = Math.max(now, nextStartAt);
    nextStartAt = at + minIntervalMs;
    if (at > now) await sleep(at - now, signal);
  }

  /** @param {Record<string, unknown>} body @param {AbortSignal} signal */
  async function send(body, signal) {
    const deadline = Date.now() + retryBudgetMs;
    for (let attempt = 0; ; attempt++) {
      await slot(signal);
      requests.count++;
      const response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
      if (response.ok) return response;
      const retryable = response.status === 429 || response.status === 503;
      const wait = retryable ? await retryDelayMs(response, attempt) : 0;
      if (!retryable || Date.now() + wait > deadline) {
        const text = retryable ? "" : await response.text().catch(() => "");
        // The status and the provider's message only; the request (and so the conversation) is never included.
        const error = new Error(`Model request failed with status ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
        Object.assign(error, { status: response.status });
        throw error;
      }
      requests.retries++;
      await sleep(wait, signal);
    }
  }

  return {
    requests,
    models: {
      /** The ids of the models the key can use. */
      async list() {
        const response = await fetchImpl(`${baseUrl}/models`, { headers: { authorization: `Bearer ${apiKey}` } });
        if (!response.ok) throw new Error(`Listing models failed with status ${response.status}`);
        const json = /** @type {{ data?: { id: string }[] }} */ (await response.json());
        return (json.data ?? []).map((model) => model.id.replace(/^models\//, ""));
      },
    },
    messages: {
      /** @param {Parameters<typeof toChatBody>[0]} params */
      stream(params) {
        const controller = new AbortController();
        /** @type {((delta: string) => void)[]} */
        const listeners = [];
        const finished = (async () => {
          const response = await send(toChatBody(params, extraBody), controller.signal);
          const sentAt = Date.now();
          /** @type {number | null} */
          let firstTokenMs = null;
          let text = "";
          let finishReason = "";
          /** @type {{ input_tokens: number, output_tokens: number } | undefined} */
          let usage;
          const decoder = new TextDecoder();
          let buffer = "";
          if (!response.body) throw new Error("The model answered without a body.");
          for await (const chunk of response.body) {
            buffer += decoder.decode(chunk, { stream: true });
            let newline;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trim();
              if (data === "[DONE]") continue;
              /** @type {any} */
              let event;
              try {
                event = JSON.parse(data);
              } catch {
                continue;
              }
              const choice = event.choices?.[0];
              const delta = choice?.delta?.content;
              if (typeof delta === "string" && delta) {
                if (firstTokenMs === null) firstTokenMs = Date.now() - sentAt;
                text += delta;
                for (const listener of listeners) listener(delta);
              }
              if (choice?.finish_reason) finishReason = choice.finish_reason;
              if (event.usage) {
                usage = { input_tokens: event.usage.prompt_tokens ?? 0, output_tokens: event.usage.completion_tokens ?? 0 };
              }
            }
          }
          onTiming?.({ firstTokenMs, totalMs: Date.now() - sentAt });
          return {
            content: [{ type: "text", text }],
            stop_reason: finishReason === "length" ? "max_tokens" : "end_turn",
            ...(usage && { usage }),
          };
        })();
        finished.catch(() => {});
        return {
          /** @param {string} event @param {(delta: string) => void} listener */
          on(event, listener) {
            if (event === "text") listeners.push(listener);
            return this;
          },
          abort: () => controller.abort(),
          finalMessage: () => finished,
        };
      },
    },
  };
}

/**
 * Picks the newest Flash-Lite model from a list of ids, the model the team's free tier allows most requests for.
 * Stable versions win over previews of the same version.
 *
 * @param {string[]} ids
 * @returns {string | null}
 */
export function pickFlashLite(ids) {
  const candidates = ids
    .filter((id) => /^gemini-[\d.]+-flash-lite/.test(id) && !/(tts|image|audio|live|embed)/.test(id))
    .map((id) => ({ id, version: Number(/^gemini-([\d.]+)/.exec(id)?.[1] ?? 0), preview: /preview|exp/.test(id) }));
  candidates.sort((a, b) => b.version - a.version || Number(a.preview) - Number(b.preview) || a.id.length - b.id.length);
  return candidates[0]?.id ?? null;
}
