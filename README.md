# Voice-first support training character

> Working title. The project name follows.

You call a phone number and become a support agent on your first shift. An AI customer is upset about an order and reacts, in real time, to how you treat them. A second AI character, the shift supervisor, puts the customer through and tells you afterwards what worked.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/), track "The Voice-First NPC". [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay) handles speech recognition, text-to-speech and turn-taking; a streaming language model plays the characters.

> **Status:** foundation. The server takes calls over ConversationRelay and answers with a streaming model, including tool calls and interruptions. The characters, the mood engine and the two voices are being built next. [docs/architecture.md](docs/architecture.md) describes the target and what exists today.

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
| `src/relay.js` | The ConversationRelay WebSocket protocol. |
| `src/twiml.js`, `src/app.js`, `src/server.js` | TwiML answer, HTTP and WebSocket routes, startup. |
| `src/security/twilio-signature.js` | Check of Twilio's `X-Twilio-Signature` for `/twiml` and the `/ws` handshake. |
| `src/persona.js`, `src/tools/` | Placeholder persona and example tool of the foundation. |
| `src/default-character.js` | Bundles persona, tools and model settings from `config.js` into the options for a `Conversation`. |
| `src/log.js` | Logging helpers that keep conversation content out of the logs. |
| `scripts/chat.js` | Talk to the agent in the terminal, without a phone call. |
| `sim/` | Simulator of the Twilio side of a call. A development tool, not imported by `src/`. |

What the foundation handles today:

- **Low latency:** the model's reply is streamed to Twilio token by token, so speech starts before the reply is complete.
- **Interruptions:** when the caller talks over the agent, generation stops and the history keeps only what the caller actually heard.
- **Tools:** the model can call tools, also several at once; text before a tool call is spoken while the tool runs.
- **Failures:** a failed model request, a refusal or a failing tool becomes a spoken sentence instead of silence.
- **Privacy:** logs contain neither what was said nor phone numbers.

## Setup

You need Node.js 22 or newer, an [Anthropic API key](https://platform.claude.com/), and for real calls an **upgraded** Twilio account with a voice-capable phone number (trial accounts cannot use ConversationRelay).

```bash
npm install
```

```bash
cp .env.example .env
```

Put your `ANTHROPIC_API_KEY` into `.env`. All other settings are optional and described in [.env.example](.env.example).

### Signature check

Twilio signs its requests. Set `TWILIO_AUTH_TOKEN` and the server checks the `X-Twilio-Signature` header of `/twiml` and of the `/ws` handshake. `TWILIO_SIGNATURE_MODE` decides what happens with a request that does not match:

| Mode | Effect |
|---|---|
| `enforce` | The request is refused with 403. Needs `TWILIO_AUTH_TOKEN`; the server does not start without it. |
| `report` | The request goes through and the mismatch is logged. Needs `TWILIO_AUTH_TOKEN`. |
| `off` | Nothing is checked. |

Default: `report` when `TWILIO_AUTH_TOKEN` is set, otherwise `off` with a warning at startup. `/health` is never checked. Each checked request logs one line with the route, mode, result and which URL form matched, nothing else. Leave it on `report` until a real call shows `result valid` for both routes, then switch to `enforce`. Without a token, anyone who finds the address can start calls.

### Try it without a phone

```bash
npm run chat
```

This runs the same conversation logic as a call, with typed text instead of speech. It costs no Twilio credit.

### Simulate a call

`sim/` plays the Twilio side of the ConversationRelay protocol (the `/twiml` webhook, then the WebSocket) against a running server, so whole calls can be run and timed without a phone and without Twilio credit. Run it against the server you started with `npm start`; you type what the caller says:

```bash
npm run sim
```

Or play a scripted call (see `sim/scripts/hello.json` for the step shapes) against a built-in stand-in for the model, which needs no API key. The run ends with the number of turns and the p50 and p95 time to first token:

```bash
npm run sim -- --fake sim/scripts/hello.json
```

Use `--url <baseUrl>` to call another server. In interactive mode, `/interrupt <heard text>`, `/dtmf <digit>` and `/hangup` act as the caller would.

The simulator also checks every message the server sends against the fields Twilio documents. A message Twilio would reject is listed in the summary, and a scripted run then exits with code 1. Key presses reach the server only when the TwiML turns on `dtmfDetection`, as with Twilio.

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
| `ANTHROPIC_API_KEY` | – | Anthropic credentials. |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Model that powers the agent. |
| `ANTHROPIC_EFFORT` | `low` | How much the model thinks before answering. Lower is faster. |
| `PUBLIC_HOST` | `RENDER_EXTERNAL_HOSTNAME`, else host of the `/twiml` request | Public hostname, without scheme. |
| `PORT` | `8080` | Port the server listens on. |
| `CR_LANGUAGE` | `en-US` | Language for speech recognition and text-to-speech. |
| `CR_TTS_PROVIDER`, `CR_VOICE` | Twilio defaults | Text-to-speech provider and voice, see [voice configuration](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration). |

## Credits

The foundation started from Twilio's [Anthropic starter kit](https://github.com/pkamp3/cr-anthropic-demo/tree/step4-tool-calling) (MIT) and was rewritten around a complete tool-calling loop, barge-in handling and tests.

## License

[MIT](LICENSE)
