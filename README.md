# Voice-first support training character

> Working title. The project name follows.

You call a phone number and become a support agent on your first shift: an AI customer is upset about an order and reacts, in real time, to how you treat her, and an AI shift supervisor puts her through and tells you afterwards what worked.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/), track "The Voice-First NPC". [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay) handles speech recognition, text-to-speech and turn-taking; a streaming language model plays both characters.

## Phone number

The number will be listed here once the service takes calls. Until then, try it without a phone (below).

## Try it in 2 minutes

**By phone.** Call the number. Ruth, the shift lead, hands you your first sentence. Calm Dana, the upset customer: apologise, show you understood, offer a concrete step. After two to three minutes Ruth debriefs you and gives you a shift code for your report at `/shift/<code>`.

**Without a phone** (Node.js 22, no key, no Twilio account), in a clone of this repository:

```bash
npm install
npm run sim -- --fake sim/scripts/judge-plays-along.json
```

## Architecture

```mermaid
flowchart LR
  caller([Caller]) -- phone --> twilio[Twilio Voice<br/>ConversationRelay]
  twilio -- "POST /twiml<br/>(signature, limits)" --> app
  twilio <-- "WebSocket /ws<br/>prompt / text tokens" --> app
  subgraph app [This server, Node.js]
    relay[relay.js] --> session[call/session.js<br/>briefing, customer, debrief]
    session --> ruth[Ruth<br/>supervisor]
    session --> dana[Customer<br/>Dana, Walter or June]
    dana --> mood[call/mood.js<br/>mood in code]
    session --> report[shift/<br/>report page]
  end
  ruth --> llm[llm/<br/>model client]
  dana --> llm
  llm --> provider[(Model provider<br/>free tier)]
  browser([Browser]) -- "/shift/code, /live" --> report
  browser -- "/call (Voice SDK)" --> twilio
```

Twilio turns the caller's speech into text and the server's text into speech; the server never touches audio. Each character is its own conversation with its own system prompt and its own history. The customer's mood is a number the server computes from what the model reports it noticed, so a caller cannot talk the model into a different mood. [docs/architecture.md](docs/architecture.md) has the call flow, the mood engine, latency, memory and the security and cost protection in detail; [docs/characters.md](docs/characters.md) describes the characters: Ruth the supervisor, and one customer per level. A first call meets Dana; after a resolved shift the next call meets quiet, disappointed Walter, then precise June, each with a case, a voice and a weighting of the techniques of their own.

| File | Role |
|---|---|
| `src/agent.js` | The conversation with the model for one character: streaming, tool loop, interruptions. Gets its system prompt, tools, model settings and fallback sentences from the caller. |
| `src/llm/` | The model client: adapter for OpenAI-compatible APIs with optional fallback provider, Anthropic SDK, chosen by configuration. |
| `src/relay.js` | The ConversationRelay WebSocket protocol. |
| `src/twiml.js`, `src/app.js`, `src/server.js` | TwiML answer, HTTP and WebSocket routes, startup. |
| `src/shift/` | The shift report: a four-digit code the supervisor speaks after the debrief, the page `/shift/<code>` (mood curve, techniques per round, outcome, tip) and `/live` (the curve of a running call, server-sent events; `/live?team=<TEAM_VIEW_TOKEN>` shows the latest call from a number in `TEAM_TEST_NUMBERS`; without the token it is a normal view). In memory, forgotten after seven days and on restart; only mood numbers and technique names, never words or numbers. See [docs/architecture.md](docs/architecture.md#shift-report). |
| `src/browser-call/`, `public/` | The browser call: the page `/call` with a Call button (Voice JavaScript SDK, served by the service itself) and `POST /call/token`, which hands out ten-minute Access Tokens that can only call our TwiML App. Off unless its four settings are set. See [docs/deploy.md](docs/deploy.md#browser-call). |
| `src/security/twilio-signature.js` | Check of Twilio's `X-Twilio-Signature` for `/twiml` and the `/ws` handshake. |
| `src/characters/`, `src/scenarios/` | The shift supervisor, customer one, her case and the loader for your own scenario files. See [docs/characters.md](docs/characters.md). |
| `src/call/` | `session.js` runs a call through its phases (greeting, customer, debrief, end) with two voices; `mood.js`, `stage-line.js` and `signals.js` hold the mood rules; `plan.js` and `levels.js` decide before the call connects whether the caller is known and which customer they meet; `forget.js` notices a request to be forgotten. |
| `src/memory/` | The memory of returning callers: a libSQL store (free Turso database, local file or in-process map), keyed by a hash of the number. See [What we store](#what-we-store). |
| `src/tools/` | Example tool of the foundation; no character uses it. |
| `src/log.js` | Structured JSON logs (pino) that keep conversation content and phone numbers out. |
| `src/metrics.js` | Time to the first spoken word per reply, p50 and p95. |
| `scripts/chat.js` | Talk to the customer or the supervisor in the terminal, without a phone call. |
| `scripts/llm-check.js` | One short request to the model provider: latency, token counts and rate-limit headers. |
| `sim/` | Simulator of the Twilio side of a call. A development tool, not imported by `src/`. |


## How it uses Twilio

- **ConversationRelay.** `POST /twiml` answers with `<Connect><ConversationRelay url="wss://…/ws">` and a `<Hangup/>` after it (`src/twiml.js`). Over the WebSocket the server receives `setup`, `prompt` (the caller's words as text), `interrupt`, `dtmf` and `error` messages, and sends `text` tokens that Twilio speaks as they arrive, and `end` to hand the call back (`src/relay.js`). Ruth's greeting is the `welcomeGreeting` attribute, so the caller hears it before any model is asked.
- **Two voices.** The TwiML declares two `<Language>` elements with ElevenLabs voices, one per character. The first token of each spoken utterance carries the character's `lang`, which selects the voice for it (`src/twiml.js`, `src/call/session.js`). Voices are configurable, and `VOICE_AUDITION=1` plays all candidate voices on a call.
- **Interruptions.** When the caller talks over a character, Twilio's `interrupt` message says what was actually played (`utteranceUntilInterrupt`). Generation stops and the character's history keeps only the heard part (`src/agent.js`). Talking over Dana counts against you.
- **Streaming.** The model's reply goes to Twilio token by token, so speech starts before the reply is complete. The time from Twilio's message with the caller's finished utterance to the first token with words is measured per reply, with p50 and p95 in the logs (`src/metrics.js`).
- **Signature check.** `X-Twilio-Signature` is checked on `/twiml` and on the `/ws` handshake (`src/security/twilio-signature.js`), and a WebSocket session only starts for a call SID that `/twiml` admitted.
- **Cost protection.** Before ConversationRelay starts, `/twiml` checks concurrent calls, calls per caller and day, and daily and total minute budgets; a call over a limit gets one spoken sentence (billed as one minute) or `<Reject>`, which Twilio does not bill (`src/limits.js`).

## Setup

You need Node.js 22 or newer, a key for a model provider (the default is free, see [Model provider](#model-provider)), and for real calls an **upgraded** Twilio account with a voice-capable phone number (trial accounts cannot use ConversationRelay).

```bash
npm install
```

```bash
cp .env.example .env
```

Put your `LLM_API_KEY` into `.env`. All other settings are optional and described in [.env.example](.env.example) and under [Configuration](#configuration). A setting that cannot work (a malformed URL or JSON, a reserved request field, fallback settings without `LLM_FALLBACK_BASE_URL`, or the removed `ANTHROPIC_MODEL` and `ANTHROPIC_EFFORT`) stops the service at startup with a message that names the variable.

### Model provider

By default the agent uses the free tier of the [Gemini API](https://ai.google.dev/gemini-api/docs/openai) through its OpenAI-compatible endpoint, so the model costs nothing. Create a key in [Google AI Studio](https://aistudio.google.com/apikey) without setting up billing and put it into `LLM_API_KEY`. The free tier has rate limits, see the provider's [rate-limit page](https://ai.google.dev/gemini-api/docs/rate-limits), and Google states on its [pricing page](https://ai.google.dev/gemini-api/docs/pricing) that free-tier content is used to improve its products.

- **Another OpenAI-compatible provider:** set `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`. If the provider needs a special request field, put it into `LLM_REQUEST_OPTIONS` as a JSON object, for example `{"reasoning_effort":"minimal"}` to keep a model that thinks a lot at its lowest level. Every request asks for token counts with `stream_options.include_usage`, which the logs report per reply; if a provider rejects that field, `{"stream_options":null}` leaves it out.
- **Fallback:** set `LLM_FALLBACK_BASE_URL`, `LLM_FALLBACK_API_KEY` and `LLM_FALLBACK_MODEL`. The same request goes once to the fallback when the first provider answers with a rate limit or a server error, is unreachable, sends nothing for eight seconds (from the request to the first event of the reply, and then between any two; keep-alive comments do not count), answers `200` with something other than an event stream, or ends the stream without a finish reason. This only happens while no word of the reply has been spoken; after that the first provider stays in charge, and a stream that falls silent after the first words ends the reply with an error. A stream that keeps sending is never cut off, however long it takes. In the worst case a call waits for both eight-second limits, about sixteen seconds, before the first word. The fallback gets only `LLM_FALLBACK_REQUEST_OPTIONS` (a JSON object, empty by default) and never `LLM_REQUEST_OPTIONS`, because a field meant for one provider can be an error at the other.
- **Anthropic:** set `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`. This is a paid API for people who bring their own key; the project's own deployment never uses it. Only this provider supports tool calls so far.

Check the setup before a real call:

```bash
npm run llm:check
```

It sends one short request and prints the model, the time to the first word, the token counts and any rate-limit headers the provider sent.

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

### Signature check

Twilio signs its requests. Set `TWILIO_AUTH_TOKEN` and the server checks the `X-Twilio-Signature` header of `/twiml` and of the `/ws` handshake. `TWILIO_SIGNATURE_MODE` decides what happens with a request that does not match:

| Mode | Effect |
|---|---|
| `enforce` | The request is refused with 403. Needs `TWILIO_AUTH_TOKEN`; the server does not start without it. |
| `report` | The request goes through and the mismatch is logged. Needs `TWILIO_AUTH_TOKEN`. |
| `off` | Nothing is checked. |

Default: `report` when `TWILIO_AUTH_TOKEN` is set, otherwise `off` with a warning at startup. On a public deployment (`PUBLIC_HOST` or `RENDER_EXTERNAL_HOSTNAME` set) without a token and without an explicit `TWILIO_SIGNATURE_MODE=off`, the server still starts but `/twiml` rejects every call and one `config_warning` names `TWILIO_AUTH_TOKEN`. For local runs with the simulator, leave `PUBLIC_HOST` unset (or set `TWILIO_SIGNATURE_MODE=off`). `/health` is never checked. `TWILIO_SIGNATURE_WS_MODE` sets the mode of the `/ws` handshake on its own (default: the same as `TWILIO_SIGNATURE_MODE`), so `/twiml` can be enforced while the handshake is still only reported.

Each valid request logs one `signature_check` event with the route, the mode, the outcome and which URL form matched, nothing else. Mismatches are logged at most once per route and minute, with the number left out since the last line in `suppressed`, so a flood of unsigned requests cannot bury the other log lines.

Start on `report`, make one real call and read the two `signature_check` lines. Switch a route to `enforce` once it shows `"outcome":"valid"`. `/twiml` accepts only POST, and a request without a `CallSid` is rejected before it is counted. Until `/twiml` is enforced, anyone who finds the address can start calls, and each of their requests with a `CallSid` counts against the call limits like a real call: it can use up the day's budget or lock a caller out for the day. The `/ws` handshake carries the same signature for every call, so it is not what protects the sessions: a session only starts for a call SID that `/twiml` admitted, once, in every mode including `off`. Any other `setup` is closed with code 1008. On a public deployment set `PUBLIC_HOST` to the public hostname, so the signed URL does not depend on headers a proxy passes on. A `PUBLIC_HOST` with a scheme or a path stops the server at startup.

### Deploy

The team runs the service on Railway's free plan. [docs/deploy.md](docs/deploy.md) explains that setup, an alternative Render Blueprint, how a free instance can be kept awake for incoming calls and what that costs, and what any other host needs. [docs/runbook.md](docs/runbook.md) is what to do when the service is down, a limit is hit or a provider fails, until the end of the judging period.

## Configuration

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `LLM_PROVIDER` | `openai-compatible` | `openai-compatible` or `anthropic`. |
| `LLM_API_KEY` | – | Key for the OpenAI-compatible provider (the free Gemini key by default). |
| `LLM_BASE_URL` | Gemini's OpenAI-compatible endpoint | Base URL of the provider, without `/chat/completions`. |
| `LLM_MODEL` | `gemini-3.5-flash-lite` (`claude-opus-5-5` for `anthropic`) | Model that powers the agent. |
| `LLM_MAX_TOKENS` | `1024` (`16000` for `anthropic`) | Upper bound of tokens per reply, thinking included. |
| `LLM_REQUEST_OPTIONS` | `{"reasoning_effort":"minimal"}` for the default Gemini provider and model, otherwise empty (for `anthropic`: low effort and prompt caching) | JSON object merged unchanged into every request. It must not set `model`, `max_tokens`, `system`, `messages`, `tools`, `stream` or `n`; the service refuses to start if it does. |
| `LLM_FALLBACK_BASE_URL`, `LLM_FALLBACK_API_KEY`, `LLM_FALLBACK_MODEL` | – | Optional second provider, see [Model provider](#model-provider). The last two need the first. |
| `LLM_FALLBACK_REQUEST_OPTIONS` | empty | JSON object for the fallback only, with the same restrictions as `LLM_REQUEST_OPTIONS`. |
| `ANTHROPIC_API_KEY` | – | Only for `LLM_PROVIDER=anthropic`. |
| `PUBLIC_HOST` | `RENDER_EXTERNAL_HOSTNAME`, else host of the `/twiml` request | Public hostname, without scheme and path. Set it on a public deployment. |
| `KEEP_AWAKE_SECONDS` | `0` (off) | `0`, or 60 to 600 whole seconds. The service then requests its own `https://<PUBLIC_HOST>/health` that often, so a free host does not put it to sleep. Needs the public host (`PUBLIC_HOST`, or `RENDER_EXTERNAL_HOSTNAME` on Render). Staying awake uses the host's free monthly allowance, see [deploy.md](docs/deploy.md#keeping-a-free-instance-awake). |
| `TWILIO_AUTH_TOKEN` | – | Account auth token, used only for the [signature check](#signature-check). |
| `TWILIO_SIGNATURE_MODE` | `report` with a token, else `off` (calls rejected on a public host, see above) | `enforce`, `report` or `off`. |
| `TWILIO_SIGNATURE_WS_MODE` | the value of `TWILIO_SIGNATURE_MODE` | The same three values for the `/ws` handshake alone. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY`, `TWILIO_API_SECRET`, `TWILIO_TWIML_APP_SID` | – | The [browser call](docs/deploy.md#browser-call) `/call`. Off unless all four are set; then `/call` and `/call/token` answer 404. |
| `SCENARIO_DIR`, `SCENARIO_FORCE` | – | Own scenarios, see [Bring your own scenario](#bring-your-own-scenario). `SCENARIO_DIR` is a folder of `*.json` files. `SCENARIO_FORCE` is a file name without `.json` (or the built-in `late-delivery`) that every call plays; an unknown name stops the start. |
| `PORT` | `8080` | Port the server listens on. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | – | A free [Turso](https://turso.tech/) (libSQL) database for the memory of returning callers, see [What we store](#what-we-store). The URL is `libsql://` or `https://` and has no credentials in it. Both are needed together. |
| `DATA_DIR` | – | Folder of a local database file (`data/` is git-ignored). Used when no Turso URL is set. Without any of the three, memory is kept in the process and lost on restart (one `config_warning` at startup). |
| `CR_LANGUAGE` | `en-US` | Language for speech recognition and text-to-speech. |
| `CR_VOICE_CUSTOMER`, `CR_VOICE_CUSTOMER_TWO`, `CR_VOICE_CUSTOMER_THREE`, `CR_VOICE_SUPERVISOR`, `VOICE_AUDITION` | see below | ElevenLabs voices of Dana, Walter, June and Ruth, and the audition mode. |
| `CR_VOICE_BANDS` | `off` | `on` or `off`: whether the customer's voice follows the server's mood. Stays `off` until a phone test confirms that Twilio accepts the band language codes (Linear LEG-78). Off: one `<Language>` per character, as before. |
| `CR_VOICE_HEATED_FROM_MOOD`, `CR_VOICE_CALM_UNTIL_MOOD`, `CR_VOICE_HEATED`, `CR_VOICE_CALM` | `7`, `3`, `1.1_0.3_0.75`, `0.95_0.7_0.75` | Take effect only with `CR_VOICE_BANDS=on` (validated at startup either way): thresholds and the `speed_stability_similarity` settings of the heated and calm band. A band replaces all settings of the configured voice. |
| `REWIND` | `on` | `on` or `off`: after the debrief the supervisor offers to replay the worst moment of the shift (say yes, or press one on a phone). `off` leaves the call as it was: debrief, shift code, end. A replay adds about fifty seconds to a call, usually one more billed minute, so `off` saves credit. See [Rewind](docs/architecture.md#rewind). |
| `REWIND_OFFER_MS`, `REWIND_REPLAY_MS` | `7000`, `40000` | Whole milliseconds (1000 to 30000, and 10000 to 120000). How long the offer waits for an answer after it has been spoken, and how much time the call must have left (before the closing lead of `MAX_CALL_SECONDS`) for a replay to be offered. |
| `CR_TTS_PROVIDER`, `CR_VOICE` | Twilio defaults | Text-to-speech provider and voice, see [voice configuration](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration). |

`CR_VOICE_CUSTOMER`, `CR_VOICE_CUSTOMER_TWO`, `CR_VOICE_CUSTOMER_THREE` and `CR_VOICE_SUPERVISOR` set the ElevenLabs voice of Dana, Walter, June and Ruth, in Twilio's format `voiceId`, `voiceId-model` or `voiceId-model-speed_stability_similarity`; an invalid value stops the service at startup, and the defaults are in [docs/characters.md](docs/characters.md#voices). To compare the candidate voices, start the service with `VOICE_AUDITION=1` and call it: every call hears the same sentence in each candidate voice ("Voice one." and so on), then it hangs up. It makes no model request and goes through the normal limits and signature check. With `CR_VOICE_BANDS=on` the audition then plays Dana's heated and calm band as voices seven and eight. Switch it off again (`0`) for real calls.

### Limits

A public number must not use up the Twilio credit, so `/twiml` checks every incoming call before ConversationRelay starts. All values are environment variables:

| Variable | Default | Limit |
|---|---|---|
| `MAX_CALL_SECONDS` | `240` | Longest call. Fifteen seconds before, the supervisor says a fixed closing line; at the limit the call is ended whatever is happening. |
| `MAX_CONCURRENT_CALLS` | `2` | Calls running at the same time. |
| `MAX_MODEL_REQUESTS_PER_CALL` | `40` | Model requests one call may make, aborted ones included. At the limit the supervisor says one fixed line and the call ends. |
| `MAX_CALLS_PER_CALLER_PER_DAY` | `4` | Calls per caller and UTC day. Numbers in `TEAM_TEST_NUMBERS` are exempt from this limit only. |
| `MAX_CALL_MINUTES_PER_DAY` | `20` | Billed minutes of all calls together per UTC day. |
| `TOTAL_CALL_MINUTES_BUDGET` | `200` | Billed minutes since the service started. `0` switches it off. |
| `CALLER_HASH_SECRET` | random per start | Secret of the keyed hash that identifies callers in logs and counters. |
| `TEAM_VIEW_TOKEN` | unset | Secret of the team view `/live?team=<token>` (needs `TEAM_TEST_NUMBERS`). At least 16 characters; shorter counts as unset and logs one `config_warning`. |
| `LOG_LEVEL` | `info` | Level of the JSON logs. `debug` adds a line per prompt, interruption and key press. |

Two limits are not variables. A WebSocket message over 64 KiB closes the socket (code 1009), and a socket that has not sent `setup` within ten seconds is closed (code 1008). A caller's sentence is cut to 1,000 characters before it reaches a model. There is no per-second throttle on model requests: `MAX_MODEL_REQUESTS_PER_CALL` bounds the total per call, and once `/ws` is signature-enforced only Twilio's speech recognition, which paces itself at speaking speed, produces prompts.

A call over a limit is answered with one spoken sentence and a hang-up the first time that caller is refused on a day, and with `<Reject reason="busy"/>` after that. Twilio documents that a rejected call is not billed. Minutes are counted per started minute, and a call needs room for a full-length call (`MAX_CALL_SECONDS`, plus one minute for the hang-up) in the daily and total budget, also for every call already running, so the budgets cannot be overshot. Callers without a number share one counter.

The counters survive a restart when a database is configured: they live in the table `limit_counters` of the same database as the caller memory (`TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, or `DATA_DIR`), so there is no new setting and no volume is needed. Only counter names with a day and a keyed caller hash are stored, never a phone number, and daily counters older than seven days are deleted at startup and once a day after that. Without a database the counters stay in memory and a restart resets them; the server logs one `limits_store` line at startup that says which one is in use. The counters are loaded once at startup and written through asynchronously, so a call never waits for the database; if the database fails, the limits keep counting in memory, one `error` line (`where: "limits_store"`, type only) is logged, and the missed counts are written when the database is back. A crash can lose the very last increment. To reset the counters, stop the service and delete the rows (`DELETE FROM limit_counters`, in the Turso shell or in `DATA_DIR/memory.db`), or just `minutes:total` to give the total budget back; the running process holds a copy, so restart it afterwards. Every refusal logs a `limit_hit` line and every call end one `call_ended` line with the counters, the call's outcome and duration, and the p50 and p95 of the time to the first spoken word; these contain only a short call id, a keyed caller hash, the limit name, the outcome and numbers.

## Tests and simulator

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

### Talk to the characters in the terminal

```bash
npm run chat                  # you are the support agent, Dana is the customer
npm run chat -- supervisor    # talk to Ruth; /debrief plays a sample debrief
```

This uses the same conversation classes as a call, with typed text instead of speech, and costs no Twilio credit. It needs `LLM_API_KEY`. The chat does not run the mood engine: Dana's mood stays where `/mood <0-10>` puts it, and her stage line is printed instead of hidden.

### Bring your own scenario

A support team can practise its own cases. Copy [`scenarios/example-internet-outage.json`](scenarios/example-internet-outage.json), then edit it. Every field is required except `openingLine`:

- `company`, `product`: invented names, no real brands.
- `whatHappened`, `customerWants`, `supportMayOffer`: lists of short sentences.
- `temperament`: the customer character. Today only `dana`.
- `startMood`: a whole number from 1 (nearly calm) to 9 (about to walk out).

```bash
SCENARIO_DIR=scenarios SCENARIO_FORCE=example-internet-outage npm run chat
```

`SCENARIO_DIR` loads every `*.json` file at startup. A faulty file stops the start and the message names the file, the field and the reason. `SCENARIO_FORCE` makes every call play one scenario. Without it the built-in case is used. Your texts reach the prompt as quoted data, never as rules. See [docs/characters.md](docs/characters.md#scenario-files).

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

### Load test

```bash
npm run load
```

Plays ten simulated calls at the same time, eight rounds each, against a server in the same process with the canned stand-in for the model (no API key, no Twilio). It prints the number of errors, p50 and p95 of the time from the caller's utterance to the first token, and heap and resident memory before and after. The exit code is 1 on any error, including an `error` line in the server's own log. `--calls <n>` and `--rounds <n>` change the size. The run measures this server, not a model provider. It builds its own limits, so the defaults of two concurrent calls stay as they are.

### Evaluate the characters

```bash
npm run eval
```

Replay mode (the default) plays hand-written dry-run calls from `eval/dry-run/` through the real server pipeline (relay, session, stage-line filter, mood engine, outcomes, debrief) with the model replaced by the written replies. It needs no API key and costs nothing. Per caller it prints the outcome, the mood curve, hard checks (no stage line spoken, replies of at most forty-five words, no markdown) and six rubric scores, and exits with code 1 if a hard check fails, a fixture is inconsistent or the average is below 4.0. The Markdown table is also written to `$GITHUB_STEP_SUMMARY` when set. `--live` lets a model play the callers against the real characters and a judge model score them; it needs `LLM_API_KEY` and uses the free tier's quota, which the deployed service shares (about eighty requests a run, see the [runbook](docs/runbook.md#4-the-model-providers-quota)). In GitHub it runs only by hand, on pull requests with the label `eval`, and for changes under `src/characters/` or `src/scenarios/`.

`--customer walter` or `--customer june` plays the same callers against customer two or three, each in their own case (default `dana`). Replay mode then reads the fixtures in `eval/dry-run/walter/` or `eval/dry-run/june/` and plays only the callers that have one. In GitHub, a run started by hand (Actions, Scenario evaluation, Run workflow) has a `customer` choice; pull requests always evaluate Dana, so they spend the free quota as before.

## What we store

The service recognises callers who phone again. This is everything it keeps about them (`src/memory/`):

- **Under which key.** Only under the keyed hash of the phone number (HMAC-SHA256 with `CALLER_HASH_SECRET`, cut to twelve hex characters; the same key as in the logs). The number itself is never stored, and the store never receives it. Without `CALLER_HASH_SECRET` the keys change on every restart, so memory needs that secret. Callers without a number get no memory at all.
- **What.** Per caller: the number of shifts and the highest level reached. Per shift: the date, the scenario id, the outcome, the customer's mood at start and end, how often each signal was counted, and the id of the last tip (a short fixed label chosen by the server). The latest twenty shifts per caller are kept.
- **What is never stored.** Phone numbers, recordings, transcripts, and anything the caller or a character said.
- **How long.** Shifts older than 90 days are deleted at every start of the service and then once a day, and a caller whose last shift is that old is forgotten completely.
- **Where.** In production in a free Turso database, which means the content (keys and the numbers above) is on a third party's servers. Locally and in tests it is a file in `DATA_DIR`. With neither configured it is kept in the process and lost on restart.
- **Delete a caller.** During Ruth's debrief the caller can say "forget me" (or "delete my data") or press the star key; the server deletes every row of their key, including the shift just played, and Ruth confirms it in one fixed sentence (`src/call/forget.js`, `src/call/session.js`). By hand, `forgetCaller(key)` of the store does the same; the key of a number is `callerKey(number)` from `src/log.js`.
- **If the database fails.** A call goes on without memory: every operation gives up after one second and logs one `error` line with the error type only.

How a call uses it: before the call connects, `/twiml` looks the caller up (`src/call/plan.js`). A returning caller hears a different greeting from Ruth, built from fixed sentences about their last shift and their last tip, with no model call. If they meet Dana again, her opening line and one section of her prompt follow how the last shift with her ended, chosen once at the start of the call. `src/call/levels.js` picks the next customer from the caller's results; today Dana is the only customer, so everyone meets her. The shift is saved when the debrief starts. If the lookup fails or takes too long, the call starts as a first call. Details are in [docs/architecture.md](docs/architecture.md#memory).

## Credits

The foundation started from Twilio's [Anthropic starter kit](https://github.com/pkamp3/cr-anthropic-demo/tree/step4-tool-calling) (MIT) and was rewritten around a complete tool-calling loop, barge-in handling and tests. The starter kit is licensed under the MIT License, Copyright (c) 2025 Twilio Inc.; its notice applies to any part of it that remains in this repository.

## License

[MIT](LICENSE)
