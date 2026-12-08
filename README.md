# Voice-first support training character

> Working title. The project name follows.

You call a phone number and become a support agent on your first shift. An AI customer is upset about an order and reacts, in real time, to how you treat them. A second AI character, the shift supervisor, puts the customer through and tells you afterwards what worked.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/), track "The Voice-First NPC". [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay) handles speech recognition, text-to-speech and turn-taking; a streaming language model plays the characters.

> **Status:** foundation. The server takes calls over ConversationRelay and answers with a streaming model (free by default), including interruptions and, with the Anthropic provider, tool calls. The characters, the mood engine and the two voices are being built next. [docs/architecture.md](docs/architecture.md) describes the target and what exists today.

## How it works

```
Caller ──phone──▶ Twilio number
                     │  POST /twiml            (what should happen with this call?)
                     ▼
                 this server ── TwiML: <Connect><ConversationRelay url="wss://…/ws">
                     ▲
                     │  WebSocket /ws, one per call
                     │    Twilio ▶ server:  setup · prompt (caller's words as text) · interrupt
                     │    server ▶ Twilio:  text tokens (spoken to the caller as they arrive)
                     ▼
                 Language model (streaming)
```

| File | Role |
|---|---|
| `src/agent.js` | The conversation with the model for one character: streaming, tool loop, interruptions. Gets its system prompt, tools, model settings and fallback sentences from the caller. |
| `src/llm/` | The model client: adapter for OpenAI-compatible APIs with optional fallback provider, Anthropic SDK, chosen by configuration. |
| `src/relay.js` | The ConversationRelay WebSocket protocol. |
| `src/twiml.js`, `src/app.js`, `src/server.js` | TwiML answer, HTTP and WebSocket routes, startup. |
| `src/persona.js`, `src/tools/` | Placeholder persona and example tool of the foundation. |
| `src/default-character.js` | Bundles persona, tools and model settings from `config.js` into the options for a `Conversation`. |
| `src/log.js` | Logging helpers that keep conversation content out of the logs. |
| `scripts/chat.js` | Talk to the agent in the terminal, without a phone call. |
| `scripts/llm-check.js` | One short request to the model provider: latency and rate-limit headers. |

What the foundation handles today:

- **Low latency:** the model's reply is streamed to Twilio token by token, so speech starts before the reply is complete.
- **Interruptions:** when the caller talks over the agent, generation stops and the history keeps only what the caller actually heard.
- **Tools (Anthropic provider only):** the model can call tools, also several at once; text before a tool call is spoken while the tool runs.
- **Failures:** a failed model request, a refusal or a failing tool becomes a spoken sentence instead of silence.
- **Privacy:** logs contain neither what was said nor phone numbers.

## Setup

You need Node.js 22 or newer, a key for a model provider (see [Model provider](#model-provider); the default is free), and for real calls an **upgraded** Twilio account with a voice-capable phone number (trial accounts cannot use ConversationRelay).

```bash
npm install
```

```bash
cp .env.example .env
```

Put your `LLM_API_KEY` into `.env`. All other settings are optional and described in [.env.example](.env.example). A setting that cannot work (a malformed URL or JSON, a reserved request field, fallback settings without `LLM_FALLBACK_BASE_URL`, or the removed `ANTHROPIC_MODEL` and `ANTHROPIC_EFFORT`) stops the service at startup with a message that names the variable.

### Model provider

By default the agent uses the free tier of the [Gemini API](https://ai.google.dev/gemini-api/docs/openai) through its OpenAI-compatible endpoint, so the model costs nothing. Create a key in [Google AI Studio](https://aistudio.google.com/apikey) without setting up billing and put it into `LLM_API_KEY`. The free tier has rate limits, see the provider's [rate-limit page](https://ai.google.dev/gemini-api/docs/rate-limits), and Google states on its [pricing page](https://ai.google.dev/gemini-api/docs/pricing) that free-tier content is used to improve its products.

- **Another OpenAI-compatible provider:** set `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`. If the provider needs a special request field, put it into `LLM_REQUEST_OPTIONS` as a JSON object, for example `{"reasoning_effort":"minimal"}` to keep a model that thinks a lot at its lowest level.
- **Fallback:** set `LLM_FALLBACK_BASE_URL`, `LLM_FALLBACK_API_KEY` and `LLM_FALLBACK_MODEL`. The same request goes once to the fallback when the first provider answers with a rate limit or a server error, is unreachable, sends nothing for eight seconds (from the request to the first byte, and then between any two chunks of the reply), answers `200` with something other than an event stream, or ends the stream without a finish reason. This only happens while no word of the reply has been spoken; after that the first provider stays in charge, and a stream that falls silent after the first words ends the reply with an error. A stream that keeps sending is never cut off, however long it takes. In the worst case a call waits for both eight-second limits, about sixteen seconds, before the first word. The fallback gets only `LLM_FALLBACK_REQUEST_OPTIONS` (a JSON object, empty by default) and never `LLM_REQUEST_OPTIONS`, because a field meant for one provider can be an error at the other.
- **Anthropic:** set `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`. This is a paid API for people who bring their own key; the project's own deployment never uses it. Only this provider supports tool calls so far.

Check the setup before a real call:

```bash
npm run llm:check
```

It sends one short request and prints the model, the time to the first word and any rate-limit headers the provider sent.

### Try it without a phone

```bash
npm run chat
```

This runs the same conversation logic as a call, with typed text instead of speech. It costs no Twilio credit.

### Take a real call

1. Start the server:

   ```bash
   npm start
   ```

2. Make it reachable from the internet, for example with [ngrok](https://ngrok.com/):

   ```bash
   ngrok http 8080
   ```

3. In the Twilio Console, open your phone number and set **A call comes in** to `https://<your-public-host>/twiml` (HTTP POST).
4. Call the number.

The WebSocket URL handed to Twilio is derived from the host Twilio called, so nothing needs updating when the ngrok address changes. Set `PUBLIC_HOST` only if the server sits behind a proxy that rewrites the `Host` header.

## Deploy

The team runs the service on Railway's free plan. [docs/deploy.md](docs/deploy.md) explains that setup, an alternative Render Blueprint, how a free instance is kept awake for incoming calls, and what any other host needs.

## Development

```bash
npm run lint
```

```bash
npm run typecheck
```

```bash
npm test
```

The tests run the conversation logic against a scripted model and a real WebSocket, so they need neither an API key nor a Twilio account. The same three commands run in CI on every pull request.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `LLM_PROVIDER` | `openai-compatible` | `openai-compatible` or `anthropic`. |
| `LLM_API_KEY` | – | Key for the OpenAI-compatible provider (the free Gemini key by default). |
| `LLM_BASE_URL` | Gemini's OpenAI-compatible endpoint | Base URL of the provider, without `/chat/completions`. |
| `LLM_MODEL` | `gemini-3.5-flash-lite` (`claude-opus-5-5` for `anthropic`) | Model that powers the agent. |
| `LLM_MAX_TOKENS` | `1024` (`16000` for `anthropic`) | Upper bound of tokens per reply, thinking included. |
| `LLM_REQUEST_OPTIONS` | empty (for `anthropic`: low effort and prompt caching) | JSON object merged unchanged into every request. It must not set `model`, `max_tokens`, `system`, `messages`, `tools`, `stream` or `n`; the service refuses to start if it does. |
| `LLM_FALLBACK_BASE_URL`, `LLM_FALLBACK_API_KEY`, `LLM_FALLBACK_MODEL` | – | Optional second provider, see [Model provider](#model-provider). The last two need the first. |
| `LLM_FALLBACK_REQUEST_OPTIONS` | empty | JSON object for the fallback only, with the same restrictions as `LLM_REQUEST_OPTIONS`. |
| `ANTHROPIC_API_KEY` | – | Only for `LLM_PROVIDER=anthropic`. |
| `PUBLIC_HOST` | `RENDER_EXTERNAL_HOSTNAME`, else host of the `/twiml` request | Public hostname, without scheme. |
| `PORT` | `8080` | Port the server listens on. |
| `CR_LANGUAGE` | `en-US` | Language for speech recognition and text-to-speech. |
| `CR_TTS_PROVIDER`, `CR_VOICE` | Twilio defaults | Text-to-speech provider and voice, see [voice configuration](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration). |

## Credits

The foundation started from Twilio's [Anthropic starter kit](https://github.com/pkamp3/cr-anthropic-demo/tree/step4-tool-calling) (MIT) and was rewritten around a complete tool-calling loop, barge-in handling and tests.

## License

[MIT](LICENSE)
