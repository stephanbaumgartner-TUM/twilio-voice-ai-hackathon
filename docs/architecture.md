# Architecture

This document describes the system we are building and where each part lives. It is the target picture: the status column in the component table says what exists today.

## The call in one paragraph

A caller dials the number and becomes a support agent on their first shift. The shift supervisor greets them and puts a customer through. The customer is upset about an order and reacts, turn by turn, to how the caller handles them: listening and concrete help calm them down, blame and policy talk make it worse. When the customer is satisfied, walks out, or time is up, the supervisor returns, says what worked and what did not, and gives one tip for the next shift. Callers who phone again are recognised and get a harder customer.

Every character is played by a language model, each with its own voice. There are three customers, one per level: Dana on the first shift, Walter on the second, June on the third (see [Memory](#memory) for how the level is chosen and [characters.md](characters.md) for who they are).

## Overview

```mermaid
flowchart LR
  caller([Caller]) -- phone or browser --> twilio[Twilio Voice]
  twilio -- "POST /twiml" --> app
  twilio <-- "WebSocket /ws (ConversationRelay)" --> app
  subgraph app [This server]
    relay[relay.js<br/>protocol] --> session[call/session.js<br/>phases]
    session --> sup[Supervisor<br/>Conversation]
    session --> cust[Customer<br/>Conversation]
    cust --> stage[call/stage-line.js]
    stage --> mood[call/mood.js]
    session --> limits[limits.js]
    session --> store[memory/store.js]
  end
  sup --> llm[llm/<br/>model client]
  cust --> llm
  llm --> provider[(Model provider)]
  store --> db[(Database)]
```

Twilio ConversationRelay turns the caller's speech into text and our text into speech. The server never touches audio. It receives the caller's words as `prompt` messages and answers with `text` tokens that are spoken as they arrive.

## Call flow

| Phase | Who speaks | What happens |
|---|---|---|
| `briefing` | Supervisor | The greeting is part of the TwiML (`welcomeGreeting`), so the caller hears it without waiting for a model. Returning callers get a different greeting (see [Memory](#memory)). Prompts in this phase reach no model. |
| `customer` | Customer | The customer's opening line (`OPENING_LINE`, no model call) is sent right after `setup`; Twilio plays it after the greeting. From then on every caller turn goes to the customer's conversation with the current mood as a note (`[mood: 7]`). The reply passes the stage-line filter, and the mood engine computes the new mood when the stage line is known. |
| `debrief` | Supervisor | Starts after the customer's reply has ended and `outcome()` reports one. For `walked_out` the customer first says `WALK_OUT_LINE`, for `timeout` `TIMEOUT_LINE`, for `resolved` `RESOLVED_LINE` (fixed lines, customer voice, no model call). Her last model reply was written before the engine knew the shift was won and can end on a question; the fixed line closes her side. The supervisor gets an evaluation of the shift built by `src/call/debrief.js` from the mood state: outcome, start and end mood, mood after each customer reply, signals counted, the round with the biggest drop of the mood (best moment) and the one with the biggest rise (worst moment), each with its round number and signals (a silence is a round of its own and marked as one), the good techniques that never counted (the signals that calm this customer, from the customer's weight table) and, on the last line, the customer's name. Round numbers and signal names only, never a transcript. The supervisor speaks a streamed closing of at most sixty words; `max_tokens` is capped at 200 (`SUPERVISOR_MAX_TOKENS`). The evaluation is a plain object, available as `CallSession.evaluation` once the debrief starts (`null` before, and for calls that end by time limit, restart or hang-up), for the shift report and the caller memory. After her streamed closing, the supervisor speaks one fixed sentence with the shift code, digit by digit (`shiftCodeLine`, for example "Your shift code is four, seven, one, two."). It is not model output (a model cannot be trusted to read digits), so it is not in her history; the interruption handler skips fixed lines, and the playback estimate that delays `end` covers the closing plus this sentence. |
| `ended` | – | The server sends `end`; the `<Hangup/>` after `<Connect>` in the TwiML finishes the call. |

At `setup` the relay claims the plan `/twiml` made, asks `chooseScenario` (`src/scenarios/index.js`) which case the call plays (the case of the plan's customer, unless `SCENARIO_FORCE` names another) and passes it to the session. The case's `temperament` names the customer character who plays it: prompt, fixed lines, voice and weight table. The case sets the start mood, the opening line and the prompts of both characters; the opening line and the start mood in the table above are those of the built-in case unless a scenario file says otherwise. A scenario file's texts reach the prompts only as quoted data after all rules, see [characters.md](characters.md#scenario-files).

`src/call/session.js` (`CallSession`) owns the phase. Each character is a separate `Conversation` with its own system prompt and its own history, because a history may only be appended to and a system prompt must not change in the middle of it.

Timeout is checked after each customer reply: `outcome()` gets the time since the opening line from an injectable clock (`now()` option of `CallSession`) and the turn count, and after each silence (see below).

**When `end` is sent.** ConversationRelay documents no event that says playback has finished, and the documentation does not say whether `end` cuts off audio that is still playing. So the session sends `end` after an estimate of the playback time of the closing (`estimateSpeechMs`: 1.5 seconds plus 0.4 seconds per word, at most 30 seconds). The risk is an estimate that is too short, which would clip the last words; the estimate errs on the long side, and a caller who hangs up earlier simply closes the socket. If the socket closes first, no `end` is sent.

**Prompts during the debrief are ignored.** The closing is a single streamed reply followed by `end`; a prompt that arrived would have to abort it or delay `end`. The supervisor's prompt line about answering a caller after the debrief is therefore unused for now. An interruption during the closing still goes to the supervisor and cuts her history to what was heard. Interruptions go to whichever character spoke last; talking over the customer counts as the `interrupted` signal for her next turn.

### One call, message by message

```mermaid
sequenceDiagram
  autonumber
  participant C as Caller
  participant T as Twilio (ConversationRelay)
  participant S as This server
  participant M as Model provider
  C->>T: dials the number
  T->>S: POST /twiml (signed)
  S-->>T: TwiML: Connect ConversationRelay, welcomeGreeting, one voice per character
  T->>C: Ruth's greeting (no model call)
  T->>S: WebSocket /ws, setup (call SID admitted by /twiml)
  S-->>T: text: Dana's opening line (fixed)
  loop each caller turn, customer phase
    C->>T: speaks
    T->>S: prompt (the caller's words as text)
    S->>M: streaming request (Dana's history, mood note)
    M-->>S: stage line, then tokens
    Note over S: stage line removed, mood computed in code
    S-->>T: text tokens as they arrive
    T->>C: Dana's voice
  end
  Note over S: outcome: resolved, walked out or time up
  S-->>T: Dana's last line (fixed)
  S->>M: streaming request (Ruth, shift evaluation as numbers)
  S-->>T: debrief tokens, then the shift code (fixed)
  S-->>T: end
  T->>C: hang-up
```

If the caller talks over a character, Twilio sends `interrupt` with the part that was played; the running request is aborted and the history keeps only that part.

### One voice per character

The TwiML declares one `<Language>` element per character, each with its own language code and `ttsProvider="ElevenLabs"` with a voice (`CR_VOICE_SUPERVISOR`, `CR_VOICE_CUSTOMER` for Dana, `CR_VOICE_CUSTOMER_TWO` for Walter, `CR_VOICE_CUSTOMER_THREE` for June, validated at startup in `src/voices.js` against Twilio's format `voiceId-model-speed_stability_similarity`; the codes are the `VOICE.language` of each character). The server sets `lang` on the first token of every reply, which selects the voice for that reply (Twilio ignores `lang` on later tokens). ConversationRelay picks the voice by language code, so the codes must differ: supervisor `en-GB`, Dana `en-US`, Walter `en-AU`, June `en-IN`. All four codes are in the table of ElevenLabs default voices on Twilio's [voice configuration page](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration). All three customers are declared on every call, not only the one the plan chose, because the case is settled at `setup` (a `SCENARIO_FORCE` may name another customer) and an unused `<Language>` costs nothing.

- **Unverified:** that the language code changes nothing but the choice of voice. Twilio's page does not say whether `en-AU` or `en-IN` also changes how ElevenLabs pronounces the text. The voice IDs of Walter and June are Twilio's example voices, not the regional defaults, so that no accent is chosen on purpose; whether a voice sounds regional with these codes shows on the first real call. If it does, another English code from the same table is the fix (one line in the character file).
- **Unverified:** that four `<Language>` elements are accepted; the page states no maximum (the audition already uses six).

Attributes of `<ConversationRelay>`: `language` and `transcriptionLanguage` are `en-US` (the caller's language), so speech recognition stays on one language for the whole call. `ttsLanguage` is the supervisor's code, so that the welcome greeting, which carries no `lang`, is meant to be spoken in her voice. The documentation does not say which setting the welcome greeting uses; if it uses `language`, the greeting is spoken in the default `en-US` voice until we find out on a real call. Adding a `<Language>` element does not make it the active language. Emotion comes from short sentences and, where the voice model supports them, inline audio tags such as `[sighs]`.

### Voice audition

With `VOICE_AUDITION=1` the service replaces the conversation by an audition (`runAudition` in `src/relay.js`, lines and candidates in `src/voices.js`). `/twiml` and `/ws` do everything as usual first: signature check, limits, admission at `setup`. Then, instead of a call session, the server sends six `text` messages at once, one per candidate voice (three for Dana, three for Ruth), each `last: true` with that voice's `lang`, each reading "Voice one." and so on, then the same sentence. After the estimated playback of all six (`estimateSpeechMs`) it sends `end` and closes the socket. There is no model call, no shift report and no welcome greeting, so a call costs only its own speech time, about a minute. Every candidate needs a language code of its own because ConversationRelay picks the voice by `lang`; the audition TwiML therefore has six `<Language>` elements: `en-US`, `en-CA`, `en-IE` (Dana's candidates) and `en-GB`, `en-AU`, `en-IN` (Ruth's).

- **Unverified:** that Twilio accepts `en-CA`, `en-IE` and `en-IN` as ElevenLabs language codes. The pages read list `en-US`, `en-GB`, `en-AU` and `en-IN` among the ElevenLabs defaults; they do not list `en-CA` and `en-IE`. An unsupported code returns error 64107 and that line is not spoken (the relay logs the code). The fix is another English code in `src/voices.js`.
- The audition TwiML sets `interruptible="none"`, so talking during it does not cut the queued voices short. The audition is capped at `MAX_CALL_SECONDS`, and its `call_ended` line has the outcome `audition`.
- **Unverified:** the TwiML page states no maximum number of `<Language>` elements; six are used.
- **Unverified:** that several `text` messages sent without waiting are played in order, each in its own voice, and that `end` after the estimate does not cut the last one. The documentation describes neither; it is the same assumption as for the closing line of a normal call.

### Whisper tips

After a customer reply, `CallSession` checks the mood engine's rounds: if neither of the last two rounds since the start (or since the last tip) lowered the mood, the supervisor speaks one fixed tip from `WHISPER_TIPS` (`src/characters/supervisor.js`) in her own voice (`lang` en-GB), at most two per call, never the same one twice, and only while the shift goes on (not when that round ended it, not after the time budget). The tip is chosen from the signals counted so far. It is not a customer round, goes into no history and starts no model request. The log gets `whisper_tip` with the tip id and round number, never the words. Silence rounds count toward the streak, since a counted silence never lowers the mood. No tip is spoken when the customer's mood is already at or below the level where the shift resolves, nor after the caller talked over the reply that was just generated. The tip is sent without making the supervisor the current speaker, so a barge-in still goes to the customer: her reply is cut to what was heard and `interrupted` is counted. If what was heard is part of the last tip only, nothing changes: no `interrupted`, no cut history. The silence timer starts after the estimated playback of the reply and the tip. `[whispering]` is used only if `CR_VOICE_SUPERVISOR` names ElevenLabs v3 or v4 (`voiceSupportsAudioTags`); every other voice gets a spoken "Psst." in front. Unverified: how the whisper sounds on a real call.

### Silence, interruptions, hang-ups

- ConversationRelay sends no event for silence, and no documented event for the end of playback. The `events` attribute of `<ConversationRelay>` offers `tokens-played`, which the TwiML page describes only as "messages about what's just been played over TTS": it gives no message format and does not say whether it fires per message or at the end of an utterance, so the session does not rely on it and keeps the estimate (`estimateSpeechMs`). In the customer phase the session starts a timer when the customer's utterance has been sent: its estimated playback time plus `silenceMs` (default seven seconds). A prompt or an interruption stops it. When it fires, the silence is a turn of its own: the mood engine counts `silence` (+1) and checks the outcome. If the shift goes on, the customer says one of her `SILENCE_LINES` (fixed, no model call) and the timer starts again, now with `silenceFollowupMs` (ten seconds after her nudge has played). Two ways out follow from that. A caller who said something at least once and then goes quiet is walked out: from the start mood of seven, three counted silences end the shift, with the debrief. A caller who has not said a single intelligible word by the time the follow-up timer fires hears the supervisor instead: a fixed goodbye (`SILENT_GOODBYE_LINE`, no model call, no debrief), then `end` after the estimated playback; the outcome is `silent` in `summary()`, the shift report and `call_ended`. `silenceMs: 0` switches the timer off.
- Unintelligible input (only filler sounds such as "uh" or "hm", or fewer than two letters and no digit; `isUnintelligible`; "mhm" and "uh-huh" count as yes) is not something the caller said. Blank prompts are already dropped by the relay and never reach the session. The customer asks in role to repeat (`REPEAT_LINE`: "Sorry, what was that?"): a fixed line, no model call, nothing in her history, no mood change, and the silence timer starts again. A second unintelligible input in a row counts as a silence exactly like the timer path (`silence` signal, then her nudge, or the supervisor's goodbye for a caller who never spoke after a nudge). A real prompt resets the count. Input that arrives while she is generating a reply is ignored.
- When the caller talks over a character, Twilio reports what was actually played. Generation stops and the history keeps only the heard part. Talking over the customer counts as the `interrupted` signal.
- When the caller hangs up, or the WebSocket dies at any point (in the middle of a streamed reply, in a tool round, during the debrief), the running model request is aborted, every timer of the session is cleared and the call's slot in the limits is released. The call ends in the log with outcome `hung_up` unless a debrief or a time limit had already decided it. Tests in `test/hardening.test.js` and `test/silence.test.js` pin this, the latter on a virtual clock.

### When something goes wrong

- **One call, never the process.** `src/relay.js` catches whatever is thrown while one WebSocket message is handled (building the session at `setup`, a turn that escapes the session). The failure is logged as `error` with `where: "relay"` and the short call id, no message. Twilio gets `{"type":"end"}`, which the documentation describes as "End the session and return control of the call to Twilio", the socket is closed with 1011, the session is closed, and the limits are told once (`onClose`) so the slot is free at once. Other calls go on.
- **A prompt without text** (a number, an object, missing, empty or only blanks) is ignored and logged as `message_ignored`; it never reaches a history. The relay and the session both check.
- **`error` messages from Twilio** are logged with their code only. Twilio's table of error codes has a column "Ends session": 64101 to 64105, 64108 to 64110 and 64114 end it, 64107 (an invalid message of ours; the connection closes after ten in a row), 64111 and 64112 (text-to-speech problems) do not, and 64106 depends. After an ending code Twilio ends the call itself, so a log line is all there is to do.
- **Model errors.** A failed request (rate limit, overload, no answer within eight seconds, a broken stream) gives the character's fixed `error` sentence, spoken as that turn's reply; the history stays valid (the sentence is the assistant message of the turn) and the next turn works. "No answer" means that the provider sent nothing for eight seconds (`MODEL_TIMEOUT_MS`), counted from the request and again after every part of the reply, so a reply that stalls halfway is cut off as well. Retries: with the OpenAI-compatible adapter a configured fallback provider is the one second attempt, without one there is none. The Anthropic client (`src/llm/anthropic.js`) never retries, because the SDK would sleep through a `Retry-After` header of up to a minute; the SDK's own timeout only covers the time until the response headers, so the wrapper adds the same eight-second limit on silence. `test/hardening.test.js` runs a 429, a 503 and a provider that never answers against the OpenAI-compatible adapter, `test/llm-anthropic.test.js` does the same and a stalled stream against the Anthropic client, each with real requests to a local server.
- **Shutdown.** On `SIGTERM` new calls get 503. After the grace period (15 seconds, so that the sentence, the closing of the sockets and of the database still fit in the 30 seconds a host gives) a running call hears the supervisor say `RESTART_LINE` (fixed, no model call) and gets `end` after the estimated playback time, instead of a dead line. A socket that is still open after that, for example a call that connected in those last seconds, gets `end` as well before it is closed; no call gets a second one.
- **A flood of rejected sockets** (made-up call SIDs on `/ws`) writes at most one `call_rejected` line per minute, with `suppressed`, the number left out since the last line.

## The mood engine

The customer's mood is a number from 0 (calm) to 10 (walks out). The scenario sets the starting value (`startMood`, a whole number from 0 to 10, also for a scenario file).

The model does not decide the mood. It only reports what it noticed in the caller's last turn, in a stage line at the very start of its output:

```
[signals: apology, restated_problem]
I mean, thank you, but that is the third time someone has said sorry to me today.
```

`[signals: none]` is valid. `src/call/stage-line.js` removes that first line from the token stream before anything is spoken, and leaves audio tags such as `[sighs]` alone. A missing or malformed stage line counts as `none`.

The filter (`createStageLineFilter({ onSignals, say })`) works on any split of the tokens. It holds text back only while the start of the reply could still become `[signals:`; a reply that starts with normal text or an audio tag is spoken at once. A stage line ends at the first `]`; text after it on the same line is spoken. A malformed stage line (bad format, newline before `]`, more than 200 characters) is dropped, counts as `none`, and is never spoken. Names that are not model signals are dropped, so a model cannot report `interrupted` or `silence`. `onSignals` is called once per reply, and the filter's `say(token, last)` fits the `say` of a `Conversation`.

`src/call/mood.js` is a set of pure functions that turn signals into the next mood:

Each customer weighs the signals in its own way. The weights are data, one table per customer (`TEMPERAMENT` in `src/characters/customer-*.js`; Dana's is `RULES` in `src/call/mood.js`), and the engine reads whichever table belongs to the customer of the call. There is no special case for any customer in the code.

| Signal | Dana | Walter | June | Reported by |
|---|---|---|---|---|
| `apology` | −1 | −1 the first time, then `repeated_apology` | 0 | model |
| `empathy` | −1 | −2 | 0 | model |
| `asked_question` | −1 | −1 | −2 | model |
| `restated_problem` | −2 | −1 | −2 | model |
| `ownership` | −2 | −2 | −1 | model |
| `concrete_step` | −2 | −2 | −2 | model |
| `honest_unknown` | – | −1 | −2 | model |
| `policy_recital` | +1 | +1 | +2 | model |
| `off_topic` | +1 | +1 | +1 | model |
| `told_to_calm_down` | +2 | +2 | +2 | model |
| `hold_or_transfer` | +2 | +2 | +2 | model |
| `dismissive` | +2 | +3 | +2 | model |
| `blamed_customer` | +3 | +3 | +3 | model |
| `rude` | +3 | +3 | +3 | model |
| `interrupted` | +1 | +2 | +1 | server |
| `silence` | +1 | +1 | +1 | server |
| `no_progress` | +1 | +1 | +1 | server, derived |
| `repeated_apology` | – | +1 | – | server, derived |

`no_progress` is derived by the session, never reported by a model: when the customer model's stage line for a caller turn holds no signal at all (`[signals: none]`, a malformed line, or only names that are not model signals) and the server measured nothing for that turn (no pending `interrupted`), the session passes `no_progress` instead. The first such turn in a row is free: a caller who answers one of the customer's questions, or sincerely asks once whether she is an AI, also gets no signal, and a model that forgets its stage line once must not cost the caller a point. From the second empty turn in a row on, each one raises every customer's mood by one point: four "okay"s from the start mood of seven end in a walk-out. Any turn with a signal resets the count. It is no calming signal, so the limit of two per call does not apply, and the late bonus does not touch it. A signal the model reports that this customer does not weigh (for example `honest_unknown` for Dana) still counts as "something was reported", so the turn is not `no_progress`.

A dash means the customer does not weigh the signal: it is not listed in that customer's prompt, and a reported one is ignored. Dana's column is the table she always had, so her behaviour did not change when the other two arrived. `repeated_apology` is never reported by a model: for a customer whose table says so (`repeats: { apology: "repeated_apology" }`), every apology after the first counts as `repeated_apology` instead. A signal with weight 0 counts (it shows in the report) but does not move the mood.

Rules:

- The change per turn is limited to two points in either direction. From the start mood of seven, one bad turn therefore does not end the shift, and the best possible caller needs three turns to resolve it.
- The same calming signal counts at most twice per call. Saying sorry ten times does not help; with Walter it hurts.
- A signal that appears twice in one turn counts once. Names the customer's table does not know are ignored. Server signals go into the same list as the model's signals for the turn they belong to.
- Outcomes: `resolved` when at least one `concrete_step` was counted and the mood is 2 or lower, or has stayed at 3 or lower for two customer turns in a row (each calming signal counts only twice, so a caller who has done everything right would otherwise get stuck at 3); `walked_out` at 10; `timeout` when the time budget ends first: by default after nine customer turns or 135 seconds, both parameters of `outcome()`. The session also runs a timer for the 135 seconds, so the budget holds when the caller keeps talking: she says her time-out line as soon as a running reply is spoken, a prompt after the budget gets no model reply, and the debrief follows. 135 rather than the ticket's upper bound of 150 seconds, because greeting (about 10 s), her time-out line (about 7 s), a full sixty-word debrief (about 25 s) and the shift code (about 5 s) must still fit into three minutes. From second 100 of the customer phase on the session passes `late: true` to `applyTurn`, and every calming signal weighs one more (still at most two per turn), so that a call arcs towards a resolution; `mood.js` reads no clock. The aim is greeting, turning point and debrief in at most three minutes for a first-time caller (`test/jury-path.test.js` plays four judge types on a virtual clock). `resolved` and `walked_out` win over `timeout`.

The current mood is passed to the model as a short stage note next to the caller's words, so the customer's tone follows the number. Because the state lives in code it can be unit-tested, and a caller cannot reset it by telling the model to calm down.

## Components

| Path | Role | Status |
|---|---|---|
| `src/server.js`, `src/app.js` | Startup, HTTP and WebSocket routes (`/twiml`, `/ws`, `/health`, `/shift/<code>`, `/live`, `/live/stream`), graceful shutdown on `SIGTERM` | exists |
| `src/shift/` | The shift report. `reports.js`: in-memory store keyed by a four-digit code; `text.js`: signal names in plain English and the deterministic tip; `pages.js`: the HTML pages and the SVG mood curve; `routes.js`: routes, rate limits, server-sent events; `rate-limit.js`. See [Shift report](#shift-report) | exists |
| `src/settings.js`, `src/config.js` | `settings.js` parses and validates settings without side effects; `config.js` is the one place that reads environment variables (the entry points load `.env` first) | exists |
| `src/twiml.js` | TwiML answer for an incoming call: two `<Language>` voices, `<Hangup/>` after `<Connect>` | exists |
| `src/relay.js` | ConversationRelay protocol for one call; hands everything else to the session. A failure while handling a message ends only that call. Throttles the `call_rejected` line, closes a socket without `setup`, cuts prompts to 1,000 characters, ends a call at its model request cap | exists |
| `src/agent.js` | `Conversation`: streaming, tool loop, interruption handling for one character | exists |
| `src/log.js` | Structured JSON logs with pino: field allowlist, caller key (keyed hash), `logEvent`, `logError` | exists |
| `src/tools/` | Example tool from the foundation; no character uses it | exists |
| `scripts/chat.js` | The same conversation logic in the terminal, without a phone | exists |
| `src/call/session.js` | Phases of a call, which character speaks, mood, end of call, silence timer | exists |
| `src/call/stage-line.js` | Stream filter for the stage line | exists |
| `src/call/mood.js` | Mood rules | exists |
| `src/call/debrief.js` | Shift evaluation and the debrief request | exists |
| `src/characters/` | System prompts, fixed lines and weight tables per character, see [characters.md](characters.md). `customer-rules.js` holds what all customers share | exists: supervisor, three customers (Dana, Walter, June) |
| `src/scenarios/` | What the customer is upset about, starting mood. `format.js` validates scenario files, `index.js` loads `SCENARIO_DIR` at startup and has `chooseScenario`, `data-block.js` puts a file's texts into a prompt as quoted data. See [characters.md](characters.md#scenario-files) | exists: three built in (late delivery for Dana, double charge for Walter, wrong plant for June), own scenarios from files |
| `src/call/signals.js` | The signals the customer may report and what each means | exists |
| `src/llm/` | Model client behind one interface: adapter for OpenAI-compatible APIs (with optional fallback provider) and the Anthropic SDK, chosen by configuration | exists |
| `src/memory/store.js`, `src/memory/db.js` | What we remember about a caller between calls: `MemoryStore` with a libSQL implementation (file locally, Turso in production) and an in-memory one. `db.js` is the shared libSQL access with a time limit per call, reused by the persistent limit counters | exists, not used by a call yet |
| `src/security/twilio-signature.js` | Signature check for `/twiml` and `/ws` | exists, not yet enforced in production |
| `src/limits.js` | Concurrency, per-caller, per-day and total budgets, call admission in `/twiml`, one connect per admitted call for `/ws`. Counters in memory or, with a database, persistent (`src/limits-store.js`) | exists |
| `src/metrics.js` | Latency per reply, p50 and p95 over the last 200 replies | exists |
| `src/keep-awake.js` | Optional timer (`KEEP_AWAKE_SECONDS`, off by default): every 60 to 600 seconds the service requests its own public `/health`, which is outbound traffic and keeps a free Railway service from sleeping. Needs `PUBLIC_HOST`. Failures are swallowed and logged at most once an hour; it is stopped when SIGTERM handling begins. Costs free allowance, see [deploy.md](deploy.md#keeping-a-free-instance-awake) | exists, not switched on in production |
| `render.yaml`, `.github/workflows/keepalive.yml` | Render Blueprint (alternative to the Railway setup) and a scheduled ping of `/health` that wakes a sleeping service but cannot be relied on to keep it awake, see [deploy.md](deploy.md) | exists |
| `sim/` | Simulator of the Twilio side of the protocol, for calls without a phone, and `sim/load.js` (`npm run load`), ten simulated calls at once against the canned model. Development tools, not imported by `src/` | exists |
| `eval/` | Scripted callers and a scoring rubric for the characters | exists: replay mode and live mode (`eval/quota.js` counts the day's requests) |

## Model access

_Status: exists. `src/llm/index.js` returns the client for the configured provider; tool calling is only supported by the Anthropic provider so far._

`Conversation` talks to a small client interface: start a streaming request, receive text deltas, get the final message, abort. `src/llm/` provides that interface for any OpenAI-compatible chat completions API and for the Anthropic API. Provider, endpoint and model are configuration. A second provider can be configured as a fallback for rate-limit and server errors, an unreachable provider, a `200` that is not an event stream, a stream that ends without a finish reason, and a provider that sends nothing for `timeoutMs` (eight seconds by default), as long as the first provider has not yet produced any non-whitespace text. The timeout is an idle timeout: it starts with the request and restarts whenever bytes of the body arrive, so a slow but steady stream completes. The worst case before the first word is therefore the idle timeout of the first provider plus that of the fallback. Once text has been spoken there is no switching; a stream that then goes silent ends with an error. The fallback receives only its own request options (`LLM_FALLBACK_REQUEST_OPTIONS`), never those of the first provider. Settings are parsed and validated by `src/settings.js`, which reads no file and no environment; `src/config.js` applies it to `process.env`, and only the entry points load `.env`. The default is the free tier of the Gemini API, so a team without a budget can run the service.

In a call the model is chosen for time to first token. The reply is streamed to Twilio token by token; nothing waits for the full reply.

## Memory

_Status: the store exists (`src/memory/`) and the call flow uses it (LEG-34, below). The limit counters share the database (see [Limits](#limits))._

`createMemoryStore(config.memory)` returns a `MemoryStore` (`init`, `getCaller`, `recordShift`, `forgetCaller`, `close`). With `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` it is a libSQL database on Turso's free tier, with `DATA_DIR` a local file (`memory.db`; this is what tests use), with neither a map in the process and one `config_warning` at startup. The tables are `callers` (key, shift count, highest level, time of the last shift) and `shifts` (key, time, scenario id, outcome, level, start and end mood, signal counts as JSON, tip id), the latest twenty shifts per caller. `recordShift` validates everything (plain objects only, ids that start with a letter, the three known outcomes, numbers in range, bounded lengths), so free text or a string of digits cannot be stored. The tip is an id the server chooses, not text. `init` deletes data older than 90 days; the clock is injectable. The key is `callerKey` of `src/log.js`; the store refuses `anonymous` and anything that is not a keyed hash, and keys change on every restart without `CALLER_HASH_SECRET`.

Every operation has a limit of one second and never throws: `getCaller` gives `null` (unknown caller), writes resolve without effect, and one `error` line (type only) is logged. A greeting therefore never waits longer than that second. `src/server.js` creates the store and runs `init` after the server is listening, so a slow database does not delay the start, and repeats it once a day. If `init` fails, the next operation creates the tables, and a database that could not be opened is opened again on the next call, so one bad moment does not switch memory off until the next restart. The one-second limit holds for the remote database; the client for a local file works synchronously, so a locked file can hold the process for up to that second. The daily run also keeps the free database in use: Turso [archives a free database after 10 days of inactivity](https://docs.turso.tech/cli/group/unarchive), and it then has to be unarchived by hand. That a daily query is enough to prevent this follows from that sentence in Turso's documentation and is not tested.

**Returning callers (LEG-34).** `/twiml` plans the call (`src/call/plan.js`): it reads the caller from the store (a bounded read, 1.5 seconds on top of the store's own second; any failure means a first-time caller), picks the customer and builds the greeting. A first-time caller, a caller without a number (`anonymous`) and a caller the store does not know get `FIRST_TIME_GREETING`; a returning caller gets `returningGreeting()`, assembled from fixed building blocks (an opener, one line about the last shift's outcome, the last tip, whether the customer is the same one) with no model call. Tips are stored as ids; `TIP_LINES` in `src/characters/supervisor.js` maps each id to one spoken sentence, and `tipIdFor(evaluation)` picks the id from the evaluation only (worst moment first, then the first good technique never used). The plan is kept by call SID until the WebSocket of that call connects and claims it once; a socket without a plan (not made by `/twiml`) is a first-time call. **Levels:** `selectCustomer` in `src/call/levels.js` is a pure function over the list `CUSTOMERS` (`src/call/plan.js`): no history gives customer one; otherwise the first customer in list order the caller has not resolved yet; if all are resolved, the customer of the latest shift that was not resolved, else the last customer. The list is Dana (`late-delivery`, level one), Walter (`double-charge`, level two) and June (`wrong-plant`, level three), so a caller who resolved Dana meets Walter next, and one who also resolved Walter meets June; a caller who did not resolve a customer meets the same one again. At `setup`, `chooseScenario` plays the case of the plan's customer (a forced scenario still wins). When a customer meets a caller again, the opening line (`RETURNING_OPENING_LINES`) and one section of the system prompt (`# Last time`, `LAST_TIME_NOTES`) refer to the result of the last shift with that customer; both are chosen when the call starts, so the prompt never changes mid-call. They apply to the built-in case only, and only when the call plays the case the plan chose; a scenario file (`SCENARIO_FORCE`, LEG-39) keeps its own opening line and prompt. In voice-audition mode (`VOICE_AUDITION=1`) `/twiml` makes no plan and the TwiML has no greeting and no `dtmfDetection`. **Saving:** when the debrief starts, the session saves the shift with the evaluation (`CallSession.evaluation`: outcome, start and end mood, signal counts, the tip id) through `recordShift`, with the id of the case that was played and the customer's level (1 for a case outside `CUSTOMERS`). Callers without a number are never saved. **Forget on request:** in the debrief phase a prompt is looked at only by `asksToBeForgotten` (`src/call/forget.js`, a keyword match such as "forget me" or "delete my data"; the text goes to no model and is never logged), and the star key arrives as a `dtmf` message (the TwiML sets `dtmfDetection="true"`; ConversationRelay sends no key presses without it). Either one calls `forgetCaller` after the call's own pending save, so that shift is deleted with the rest and no later one is saved, and the supervisor says a fixed line (`FORGOTTEN_LINE`; `NOTHING_TO_FORGET_LINE` for a caller without memory; `FORGET_FAILED_LINE` if the store failed, and the caller may ask again). While she is still speaking the debrief, the request waits for the end of it. The next call from that number starts like a first call. A key press before the debrief does nothing.

Callers are recognised by a keyed hash (HMAC-SHA256) of their phone number. The number itself is never stored. Per caller we keep numbers only: how many shifts, the level reached, and per shift the scenario, the outcome, the mood at start and end, the signals counted and the last tip. No recordings and no transcripts. Entries older than 90 days are deleted. If the store is unreachable, the call runs without memory.

## Security and privacy

- **Signature (exists).** Twilio signs its webhook and its WebSocket handshake (`X-Twilio-Signature`, HMAC-SHA1 with the account auth token). `src/security/twilio-signature.js` checks both. `TWILIO_SIGNATURE_MODE` is `enforce` (refuse with 403; for the handshake before the WebSocket is accepted), `report` (let through, log a mismatch) or `off`; the default is `report` with `TWILIO_AUTH_TOKEN` and `off` without. **Public deployment without a token:** with a public host (`PUBLIC_HOST` or `RENDER_EXTERNAL_HOSTNAME`), no `TWILIO_AUTH_TOKEN` and no explicit `TWILIO_SIGNATURE_MODE=off`, the settings carry `refuseCalls`: the server still starts (`/health` and keep-awake work), logs one `config_warning` that names `TWILIO_AUTH_TOKEN`, and `/twiml` answers every call with `<Reject>` right after the signature step, before any limit. The order on `/twiml` is: signature, refuse-calls, drain, call SID, admit. The webhook URL is built as `https://` plus the configured `PUBLIC_HOST`, else the forwarded host, else the `Host` header, because the TLS-terminating proxy hides the scheme from the server. **Unverified:** which URL form Twilio signs for the WebSocket handshake is not documented, so the check tries `wss://` and `https://`, each with and without `:443`, and logs which one matched (event `signature_check` with route, mode, outcome and the matched variant; nothing of the request). The first real call (LEG-21) shows it; the team switches to `enforce` after that, and `TWILIO_SIGNATURE_WS_MODE` can keep the handshake on `report` while `/twiml` is already enforced. Mismatches are logged at most once per route and minute, with a count. Without `PUBLIC_HOST` the check trusts the proxy's `X-Forwarded-Host`; whether the host's proxy overwrites a value sent by a client is unverified, so a public deployment sets `PUBLIC_HOST`. **Admission on `/ws`:** the signature of the handshake is the same for every call, because the WebSocket URL never changes, so it cannot tell calls apart. What limits its use is the admission: `/ws` starts a call session only for a `setup` whose call SID `/twiml` admitted (`limits.connect`), only once per call, and only within the minute the call has to connect. While a call is waited for or running, a repeated `/twiml` request for its SID (Twilio asking again after a timeout, or the fallback URL redirecting to the service) is counted as the same call and restarts that minute, at most up to two minutes after the first request; after the call has ended, the same SID is a new call. `/twiml` accepts only POST (any other method gets 405 and touches nothing), and a POST without a call SID is answered with `<Reject>` before `limits.admit`, so it counts nowhere; `admit` itself rejects a missing SID. Any other `setup` (unknown SID, a SID that is already connected, an expired admission) gets no session and no model request; the socket is closed with 1008 and one `call_rejected` line with the short call id is logged. The rejected socket never touches the counters of a running call, and a second `setup` on a socket is ignored. This holds in every signature mode. **Still open:** in `report` and `off` mode an unsigned `/twiml` request is admitted and counts against the limits like a real call, and someone who knows a call SID that was just admitted could connect before Twilio does (it needs that SID, and only the first connection counts). The webhook and the handshake have only been tested against the simulator and the signature fixtures of Twilio's helper library, not against Twilio itself.
- **Logs (exists).** Nothing the caller or a character said and no phone numbers. `src/log.js` writes one JSON object per line with pino; the logger takes only a fixed list of fields (short call id, caller key, phase, outcome, latency, token counts, duration, limit counters, error summary) and only plain values, so other fields are dropped. The caller key is the first twelve hex characters of an HMAC-SHA256 of the number with `CALLER_HASH_SECRET`; without that variable the server starts with a random secret and warns once (`config_warning`), so keys change on every restart. Errors are logged as `error` events with the error's type and status code, never with its message or stack, because a message can quote the request. Tests run a simulated call with marker strings and a phone number and fail if any of them shows up in a log line, and check that every line parses as JSON. The level comes from `LOG_LEVEL` (default `info`; `debug` adds one line per prompt, interruption and key press). There is no external log service and no public metrics endpoint; `/health` returns only `status` and `uptimeSeconds`. The public shift pages (`/shift`, `/live`) show only mood numbers and technique names, see [Shift report](#shift-report).
- **Secrets.** Only in `.env` locally and in the host's environment settings.

## Shift report

Every admitted call gets a report and a four-digit shift code when its session starts (`relay.js` calls `startShift`, `app.js` creates it in `src/shift/reports.js`). The session reports each customer round as the mood engine counts it (mood after the round, change, signal names) and hands over the evaluation when the debrief starts; a call that ends another way closes its report with how it ended (`hung_up`, `out_of_time`, `cut_off`, `restart`). The supervisor announces the code after the debrief (see the call flow).

- **Code and storage.** The code is `crypto.randomInt(0, 10000)` padded to four digits, redrawn while it is in use. Reports are kept in memory: a restart or deployment forgets them, and so does the seven-day expiry (counted from the start of the call). At most 500 reports are kept, the oldest are dropped first. A report holds the start mood, per round the mood, change and signal names, the outcome and the evaluation. It holds no conversation text, no phone number and no caller key; the only thing it remembers about the caller is a flag whether the number is one of `TEAM_TEST_NUMBERS`.
- **`/shift/<code>`.** One HTML document with inline CSS and an inline SVG mood curve (one point per round, plus a faint start dot), the techniques of each round as plain English (`SIGNAL_PHRASES` in `src/shift/text.js`), the outcome and a tip. The tip comes from the evaluation only (`tipFor`): the worst moment (the round after which she got angrier most) with a fixed advice for the signal that caused it, then the first good technique that never counted. A running shift refreshes itself every five seconds (a `<meta>` refresh, no script).
- **`/live`.** Asks for the code and then draws the same curve from server-sent events at `/live/stream?code=<code>`. Events: `snapshot` (everything so far, sent on connect), one `round` per customer round, `end` (outcome). The stream for a code closes after `end`; the browser's own reconnect is not used after that. **Video mode:** `/live?team=1` (offered only when `TEAM_TEST_NUMBERS` is set) follows the latest call from a team number: the stream starts with the latest team report or `waiting`, sends a new `snapshot` when the next team call starts and stays open. Neither the number nor the code appears on the page or in the events, and nothing is logged for these routes.
- **Protection.** The routes are not behind the Twilio signature check, because a browser calls them. They open no cost path: they read the in-memory reports and never call a model or Twilio. Per client address (the last `X-Forwarded-For` entry, else the socket address) 30 requests a minute; all lookups of unknown codes together are limited to 60 a minute, so rotating addresses does not help to guess codes; at most 20 open streams, three per client; a stream is closed after 15 minutes (the browser reconnects), a heartbeat comment goes out every 15 seconds, and streams are closed when the server stops. The pages send `Cache-Control: no-store`, `noindex` and a content security policy that allows only the page's own inline script and style and connections to the same origin. Nothing is loaded from another server.
- **Why four digits are acceptable.** Someone who guesses a code sees mood numbers and names of techniques of one practice call, nothing else: no words of the call, no number, no way to reach the caller. Ten thousand codes, an enforced lookup budget (60 misses a minute against at most 500 live reports) and a seven-day expiry make finding a particular report by guessing impractical, and the damage of a hit is near nothing. A caller who shares their code shares their score.

## Limits

_Status: exists. Counters are persistent when a database is configured, in memory otherwise (LEG-49)._

A public phone number invites abuse, and every minute of a call costs Twilio credit. `src/limits.js` holds the counters behind a small store interface (`get`, `add`) and decides in `/twiml`, before ConversationRelay starts. All values come from `src/config.js` (defaults in the [README](../README.md#limits)).

- **Admission.** In this order: concurrent calls (over: `<Reject reason="busy"/>`); then total minute budget, minutes per day and calls per caller and day. Over one of those, the first refusal per caller and UTC day is a short `<Say>` (default voice) with `<Hangup/>`; every later one is `<Reject reason="busy"/>`. Twilio documents that `<Reject>` is not billed; `<Say>` answers the call, so it counts as one minute. A call is also refused when the remaining daily or total minutes are fewer than a full-length call needs for itself and for every call already running, so a running call cannot overshoot a budget. A full-length call is reserved as `ceil(MAX_CALL_SECONDS / 60) + 1` minutes, because the cutoff runs from `setup` and the hang-up takes a moment more. A spoken refusal is only used while it still fits the budgets; otherwise the call is rejected.
- **Counting.** An admitted call counts as running from `/twiml` until its WebSocket closes, or until a minute passes without a `setup` for its call SID; such a call is charged as a full-length call. At the end it adds `ceil(seconds / 60)` minutes (at least one), measured from admission, to the daily and total counters. Callers are keyed by an HMAC of the number (`callerKey` in `src/log.js`, secret `CALLER_HASH_SECRET`); callers without a number share the key `anonymous`. `TEAM_TEST_NUMBERS` are exempt from the per-caller limit only.
- **Persistence (LEG-49).** `src/limits-store.js` is a second `CounterStore` that keeps the counters in the table `limit_counters` (`name`, `value`, `day`) of the memory database, opened with the same settings (`TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN` or `DATA_DIR`), so no new setting and no Railway volume are needed. Without a database `createCounterStore` returns the in-memory store, and one `limits_store` line says which store is in use. **Read path:** `get` and `add` stay synchronous, because the check in `/twiml` must not wait. The counters are loaded once at startup (`init`, before the server listens, bounded by the database's one-second limit per operation) into a copy in memory; every `add` updates the copy and queues a write of the counter's absolute value from the copy (which is the truth once the load succeeded, so a write that timed out but still committed does no harm when sent again), run one after the other in the background. **Failure:** a failed load or write never reaches the call. The limits keep counting in memory, the first failure of a stretch logs one `error` line (`where: "limits_store"`, type only, no message), and the next write retries the load and the missed increments, merging them without double counting. **Trade-off:** a crash or kill in the instant between an `add` and its write loses that increment, and the server holds the only copy while it runs, so the service must run as one instance and changes made in the database by hand take effect at the next restart. **Content:** only names built by `limits.js` are stored (`minutes:total`, `minutes:<day>`, `calls:<day>:<key>`, `refused:<day>:<key>`, with the keyed caller hash or `anonymous`); anything else is kept in memory only, so a phone number cannot reach the table. Rows of days older than seven days are deleted at startup and then once a day, in the database and in the copy. **Reset:** stop the service, `DELETE FROM limit_counters` (or only `WHERE name = 'minutes:total'`) in the Turso shell or in `memory.db`, start it again.
- **Resource limits on `/ws`.** `@fastify/websocket` is registered with `maxPayload` of 64 KiB (`MAX_WS_MESSAGE_BYTES` in `src/app.js`): a larger message closes the socket with 1009 before it is parsed, so no session and no model request follows. A socket that has not sent `setup` within ten seconds (`SETUP_TIMEOUT_MS` in `src/relay.js`, cleared on `setup` and on close, unref'd) is closed with 1008 and logged as one throttled `call_rejected` line with `reason: "no_setup"`. At the relay a `voicePrompt` is cut to 1,000 characters (`MAX_PROMPT_CHARS`) before the session sees it, so a history never holds more. Every model request of a call, both characters and also those aborted by barge-in, goes through `capModelRequests` (`src/llm/request-cap.js`), a wrapper around the client that the relay creates per call. At `MAX_MODEL_REQUESTS_PER_CALL` (default 40) the next request is not sent: it fails like an aborted one (nothing is spoken or stored), one `call_limit` line is logged (`callId`, `limit`, no content), the session is closed, the supervisor says the fixed `CALL_LIMIT_LINE` and `end` follows after the estimated playback, exactly once; the socket close then releases the limits. A reply aborted before its first token is no turn, so the number of turns does not bound the requests; this cap does. There is deliberately no per-second throttle: the cap bounds the total per call, and once `/ws` is signature-enforced the rate is bounded by speech pace (prompts come from Twilio's speech recognition).
- **Inside the call.** `CallSession` starts two timers at `setup`. `MAX_CALL_SECONDS` minus fifteen seconds: a running model reply is aborted and the supervisor says the fixed `OUT_OF_TIME_LINE` (no model call), then `end` follows after the estimated playback time. At `MAX_CALL_SECONDS`: `end` (if not sent yet) and the socket is closed, whatever else is going on.
- **Logs.** `limit_hit` and `call_ended` are single JSON lines (`logEvent` in `src/log.js`) with a short call id, the caller key, the limit name and the counters. Never a number or anything said. `call_ended` is the one line per call; it also carries the outcome, the duration and the latency percentiles (see [Latency](#latency)).

## Latency

_Status: exists._

Each customer reply is measured from the final `prompt` message (`last` not false) to the first `text` token with words in it that is sent back to Twilio. `src/metrics.js` keeps the last 200 replies of the whole process in a ring buffer and computes p50 and p95 (nearest rank). The call session starts a timer for every prompt it answers; prompts in the briefing, debrief or after the end start none, and a reply that is interrupted or replaced before its first word leaves no sample, so no measurement can fire on an unrelated token. Time is taken with `performance.now()`; tests inject a clock.

What is logged:

- `turn_completed` for every measured reply: `callId`, `phase`, `latencyMs`, and `inputTokens` and `outputTokens` when the model reports usage.
- `call_ended` at every call end, with `p50Ms`, `p95Ms` and `latencySamples` of the window (`null` while it is empty), next to `outcome`, `durationSeconds`, `turns` and the minute counters of [Limits](#limits). The percentiles cover the process, not only this call, so a long-running service shows a stable picture. `outcome` is the shift's result (`resolved`, `walked_out`, `timeout`), `out_of_time` or `cut_off` when the time limit ended the call, `hung_up` when the caller left, or `never_connected`.

The target is a p50 below 1.5 seconds.

**Measured so far.** The live scenario evaluation (`npm run eval -- --live`) measures the model's time to first token for every character reply, from sending the request, on a GitHub Actions runner against the free `gemini-3.5-flash-lite` tier. Run of 9 December 2026 on pull request 35 (results posted as a comment on that pull request): customer replies p50 566 ms and p95 829 ms (27 replies), all character replies p50 566 ms and p95 1,172 ms (31 replies). This is the model's share only. On a phone call Twilio's speech recognition first has to decide that the caller has finished, and the text-to-speech has to start; both happen inside Twilio before and after the server's measurement window. Numbers from real calls follow with the first call (LEG-21) and will be in the `call_ended` lines.

## Testing

_Status: exists. Unit, protocol, load and replay-evaluation tests run in CI on every pull request; the live evaluation runs for changes to the characters or scenarios._

- **Unit tests** for the conversation logic with a scripted model, for the mood rules and the stage-line filter.
- **Protocol tests** that run a call over a real WebSocket against the server.
- **Load test** (`npm run load`, a small version in `test/load.test.js`): ten simulated calls at once, eight rounds each, with the number of errors, p50 and p95 of the reply latency and memory before and after.
- **Simulated calls** with `sim/`, including interruptions, silence and hang-ups, also used to measure latency. The simulator rejects messages that Twilio would reject, so a wrong field shows up in a test and not as silence on the phone.
- **Scenario tests** in `eval/`: scripted callers play against the characters, and each call is scored against a fixed rubric.

None of these needs an API key or a Twilio account, except the live mode of the scenario tests.
