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
| `src/characters/`, `src/scenarios/` | The shift supervisor, customer one and her case. See [docs/characters.md](docs/characters.md). |
| `src/call/` | `session.js` runs a call through its phases (greeting, customer, debrief, end) with two voices; `mood.js`, `stage-line.js` and `signals.js` hold the mood rules. |
| `src/tools/` | Example tool of the foundation; no character uses it. |
| `src/log.js` | Structured JSON logs (pino) that keep conversation content and phone numbers out. |
| `src/metrics.js` | Time to the first spoken word per reply, p50 and p95. |
| `scripts/chat.js` | Talk to the customer or the supervisor in the terminal, without a phone call. |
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

Default: `report` when `TWILIO_AUTH_TOKEN` is set, otherwise `off` with a warning at startup. `/health` is never checked. `TWILIO_SIGNATURE_WS_MODE` sets the mode of the `/ws` handshake on its own (default: the same as `TWILIO_SIGNATURE_MODE`), so `/twiml` can be enforced while the handshake is still only reported.

Each valid request logs one `signature_check` event with the route, the mode, the outcome and which URL form matched, nothing else. Mismatches are logged at most once per route and minute, with the number left out since the last line in `suppressed`, so a flood of unsigned requests cannot bury the other log lines.

Start on `report`, make one real call and read the two `signature_check` lines. Switch a route to `enforce` once it shows `"outcome":"valid"`. Until `/twiml` is enforced, anyone who finds the address can start calls, and each of their requests counts against the call limits like a real call: it can use up the day's budget or lock a caller out for the day. On a public deployment set `PUBLIC_HOST` to the public hostname, so the signed URL does not depend on headers a proxy passes on. A `PUBLIC_HOST` with a scheme or a path stops the server at startup.

### Try it without a phone

```bash
npm run chat                  # you are the support agent, Dana is the customer
npm run chat -- supervisor    # talk to Ruth; /debrief plays a sample debrief
```

This runs the same conversation logic as a call, with typed text instead of speech. It costs no Twilio credit. With the customer, `/mood <0-10>` sets the mood she is told about; until the mood engine exists it does not change by itself, and her stage line is printed instead of hidden.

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

### Evaluate the characters

```bash
npm run eval
```

Replay mode (the default) plays hand-written dry-run calls from `eval/dry-run/` through the real server pipeline (relay, session, stage-line filter, mood engine, outcomes, debrief) with the model replaced by the written replies. It needs no API key and costs nothing. Per caller it prints the outcome, the mood curve, hard checks (no stage line spoken, replies of at most forty-five words, no markdown) and six rubric scores, and exits with code 1 if a hard check fails, a fixture is inconsistent or the average is below 4.0. The Markdown table is also written to `$GITHUB_STEP_SUMMARY` when set. `--live` is not built yet: it waits for the model client in `src/llm/`.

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

## Limits

A public number must not use up the Twilio credit, so `/twiml` checks every incoming call before ConversationRelay starts. All values are environment variables:

| Variable | Default | Limit |
|---|---|---|
| `MAX_CALL_SECONDS` | `240` | Longest call. Fifteen seconds before, the supervisor says a fixed closing line; at the limit the call is ended whatever is happening. |
| `MAX_CONCURRENT_CALLS` | `2` | Calls running at the same time. |
| `MAX_CALLS_PER_CALLER_PER_DAY` | `4` | Calls per caller and UTC day. Numbers in `TEAM_TEST_NUMBERS` are exempt from this limit only. |
| `MAX_CALL_MINUTES_PER_DAY` | `20` | Billed minutes of all calls together per UTC day. |
| `TOTAL_CALL_MINUTES_BUDGET` | `200` | Billed minutes since the service started. `0` switches it off. |
| `CALLER_HASH_SECRET` | random per start | Secret of the keyed hash that identifies callers in logs and counters. |
| `LOG_LEVEL` | `info` | Level of the JSON logs. `debug` adds a line per prompt, interruption and key press. |

A call over a limit is answered with one spoken sentence and a hang-up the first time that caller is refused on a day, and with `<Reject reason="busy"/>` after that. Twilio documents that a rejected call is not billed. Minutes are counted per started minute, and a call needs room for a full-length call (`MAX_CALL_SECONDS`, plus one minute for the hang-up) in the daily and total budget, also for every call already running, so the budgets cannot be overshot. Callers without a number share one counter.

The counters are in memory: a restart resets them. A free persistent store is a follow-up. Every refusal logs a `limit_hit` line and every call end one `call_ended` line with the counters, the call's outcome and duration, and the p50 and p95 of the time to the first spoken word; these contain only a short call id, a keyed caller hash, the limit name, the outcome and numbers.

## Credits

The foundation started from Twilio's [Anthropic starter kit](https://github.com/pkamp3/cr-anthropic-demo/tree/step4-tool-calling) (MIT) and was rewritten around a complete tool-calling loop, barge-in handling and tests.

## License

[MIT](LICENSE)
