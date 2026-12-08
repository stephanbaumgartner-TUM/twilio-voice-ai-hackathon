# Twilio Voice AI Hackathon – Voice Agent

A real-time voice AI agent you can call on the phone. [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay) handles speech recognition, text-to-speech and turn-taking; [Claude](https://platform.claude.com/docs) decides what the agent says and does.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/). It started from Twilio's [Anthropic starter kit](https://github.com/pkamp3/cr-anthropic-demo/tree/step4-tool-calling) (MIT) and was rewritten around a complete tool-calling loop, barge-in handling and tests.

> **Status:** working foundation. The agent's concrete job (Track 1) or character (Track 2) is still being decided, see [docs/PROJEKT.md](docs/PROJEKT.md).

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
                 Claude (streaming, with tools)
```

| File | Role |
|---|---|
| `src/persona.js` | Who the agent is: greeting, system prompt, fallback lines. **Start here to shape the agent.** |
| `src/tools/` | What the agent can do. One file per tool, registered in `index.js`. |
| `src/agent.js` | The conversation with Claude for one call: streaming, tool loop, interruptions. |
| `src/relay.js` | The ConversationRelay WebSocket protocol. |
| `src/twiml.js`, `src/app.js`, `src/server.js` | TwiML answer, HTTP/WebSocket routes, startup. |
| `scripts/chat.js` | Talk to the agent in the terminal, without a phone call. |

What the agent handles today:

- **Low latency:** Claude's reply is streamed to Twilio token by token, so speech starts before the reply is complete.
- **Interruptions:** when the caller talks over the agent, generation stops and the history keeps only what the caller actually heard.
- **Tools:** the model can call tools, also several at once; text before a tool call ("One moment…") is spoken while the tool runs.
- **Failures:** a failed model request, a refusal or a failing tool becomes a spoken sentence instead of silence.

## Setup

You need Node.js 22 or newer, an [Anthropic API key](https://platform.claude.com/), and for real calls an **upgraded** Twilio account with a voice-capable phone number (trial accounts cannot use ConversationRelay).

```bash
npm install
```

```bash
cp .env.example .env
```

Put your `ANTHROPIC_API_KEY` into `.env`. On your own machine you can instead sign in with `ant auth login` and delete that line; a deployed server needs the key. All other settings are optional and described in [.env.example](.env.example).

### Try it without a phone

```bash
npm run chat
```

This runs the same conversation logic as a call, with typed text instead of speech. Use it to iterate on the prompt and tools; it costs no Twilio credit.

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

## Development

```bash
npm test
```

```bash
npm run typecheck
```

The tests run the conversation logic against a scripted model and a real WebSocket, so they need neither an API key nor a Twilio account.

To add a tool, copy `src/tools/time.js`, describe when the model should use it, and add it to the list in `src/tools/index.js`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | – | Anthropic credentials. |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Model that powers the agent. |
| `ANTHROPIC_EFFORT` | `low` | How much the model thinks before answering. Lower is faster. |
| `PUBLIC_HOST` | host of the `/twiml` request | Public hostname, without scheme. |
| `PORT` | `8080` | Port the server listens on. |
| `CR_LANGUAGE` | `en-US` | Language for speech recognition and text-to-speech. |
| `CR_TTS_PROVIDER`, `CR_VOICE` | Twilio defaults | Text-to-speech provider and voice, see [voice configuration](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration). |

## License

[MIT](LICENSE)
