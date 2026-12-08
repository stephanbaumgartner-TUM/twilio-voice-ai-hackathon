// @ts-check
import Anthropic from "@anthropic-ai/sdk";
import { ModelProviderError } from "./openai-compatible.js";

/**
 * The Anthropic SDK client with a limit on silence.
 *
 * The SDK's own `timeout` only runs until the response headers have arrived, so a reply that stalls in the
 * middle of its stream would keep a caller waiting without end. The timer here runs from the request on and
 * starts over with every event of the reply. When it fires, the request is cancelled and `finalMessage()`
 * rejects with a `ModelProviderError` whose code is `timeout`, the same error the OpenAI-compatible
 * adapter gives.
 *
 * The SDK's retries are off. It sleeps for as long as a rate-limited answer's `Retry-After` header says,
 * up to a minute, and a caller would hear nothing in that time. A failed request gives the character's fixed
 * "error" sentence at once instead.
 *
 * @param {object} options
 * @param {string} options.apiKey
 * @param {number} options.timeoutMs How long the provider may send nothing.
 * @param {string} [options.baseURL] Another address than the SDK's own. The tests use it.
 * @returns {import("./types.js").ModelClient}
 */
export function createAnthropicClient({ apiKey, timeoutMs, baseURL }) {
  const client = new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 0, ...(baseURL ? { baseURL } : {}) });
  const timeoutError = () =>
    new ModelProviderError("primary", "Model provider primary did not answer in time", { code: "timeout" });

  return {
    messages: {
      stream(params) {
        const stream = client.messages.stream(params);
        let timedOut = false;
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            timedOut = true;
            stream.abort();
          }, timeoutMs);
        };
        arm();
        stream.on("streamEvent", arm);
        // The SDK emits "end" after a finished reply, after an error and after an abort.
        stream.on("end", () => clearTimeout(timer));

        return {
          on(event, listener) {
            stream.on(event, listener);
            return this;
          },
          async finalMessage() {
            try {
              return await stream.finalMessage();
            } catch (error) {
              // Before the headers the SDK's own timeout can fire first; both mean the same to a caller.
              if (timedOut || error instanceof Anthropic.APIConnectionTimeoutError) throw timeoutError();
              throw error;
            }
          },
          abort() {
            clearTimeout(timer);
            stream.abort();
          },
        };
      },
    },
  };
}
