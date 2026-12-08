// @ts-check

// The part of a model client that `Conversation` uses. The Anthropic SDK client, the adapter in
// `openai-compatible.js` and the scripted fake of the tests all fit it.

/**
 * What a finished model response contains. Both `text` and `tool_use` blocks are
 * valid history content, so `Conversation` can store `content` as it is.
 *
 * @typedef {object} ModelMessage
 * @property {import("@anthropic-ai/sdk").Anthropic.ContentBlockParam[]} content
 * @property {string | null} stop_reason `tool_use`, `max_tokens`, `refusal` or anything else for a normal end.
 * @property {{ input_tokens: number, output_tokens: number }} [usage] Token counts, when the provider reports them.
 */

/**
 * @typedef {object} ModelStream
 * @property {(event: "text", listener: (delta: string) => void) => unknown} on
 *   Text deltas as they arrive. Other events are not used.
 * @property {() => Promise<ModelMessage>} finalMessage Rejects with an error named
 *   `APIUserAbortError` after `abort()`.
 * @property {() => void} abort Cancels the request. No text is emitted afterwards.
 * @property {Headers | null} [responseHeaders] Set by the adapter once the response has arrived.
 * @property {string} [servedBy] `primary` or `fallback`, set by the adapter.
 */

/**
 * @typedef {object} ModelClient
 * @property {{ stream: (params: import("@anthropic-ai/sdk").Anthropic.MessageStreamParams) => ModelStream }} messages
 */

export {};
