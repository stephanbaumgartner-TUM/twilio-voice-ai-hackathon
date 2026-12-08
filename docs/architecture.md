# Architecture

This document describes the system we are building and where each part lives. It is the target picture: the status column in the component table says what exists today.

## The call in one paragraph

A caller dials the number and becomes a support agent on their first shift. The shift supervisor greets them and puts a customer through. The customer is upset about an order and reacts, turn by turn, to how the caller handles them: listening and concrete help calm them down, blame and policy talk make it worse. When the customer is satisfied, walks out, or time is up, the supervisor returns, says what worked and what did not, and gives one tip for the next shift. Callers who phone again are recognised and get a harder customer.

Both characters are played by a language model. Each has its own voice.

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
| `briefing` | Supervisor | The greeting is part of the TwiML (`welcomeGreeting`), so the caller hears it without waiting for a model. Returning callers get a different greeting. |
| `customer` | Customer | The customer's opening line is sent right after `setup`. From then on every caller turn goes to the customer's conversation, and the mood is updated after each reply. |
| `debrief` | Supervisor | Starts when the mood engine reports an outcome or the time budget runs out. The supervisor gets the numbers of the shift (signals counted, mood curve, outcome), not a transcript. |
| `ended` | – | The server sends `end`; the TwiML hangs up. |

The session owns the phase. Each character is a separate `Conversation` with its own system prompt and its own history, because a history may only be appended to and a system prompt must not change in the middle of it.

### Two voices

The TwiML declares two `<Language>` elements with different language codes and a voice each. The server sets `lang` on the first token of every reply, which selects the voice for that reply. Speech recognition stays on one language for the whole call. Emotion comes from short sentences and, where the voice model supports them, inline audio tags such as `[sighs]`.

### Silence, interruptions, hang-ups

- ConversationRelay sends no event for silence. The session starts its own timer when a character has finished speaking; after a pause the character reacts in role, after a longer one the supervisor ends the shift.
- When the caller talks over a character, Twilio reports what was actually played. Generation stops and the history keeps only the heard part. Talking over the customer counts as the `interrupted` signal.
- When the caller hangs up, the WebSocket closes, running requests are aborted and the shift is stored as it stands.

## The mood engine

The customer's mood is a number from 0 (calm) to 10 (walks out). The scenario sets the starting value.

The model does not decide the mood. It only reports what it noticed in the caller's last turn, in a stage line at the very start of its output:

```
[signals: apology, restated_problem]
I mean, thank you, but that is the third time someone has said sorry to me today.
```

`[signals: none]` is valid. `src/call/stage-line.js` removes that first line from the token stream before anything is spoken, and leaves audio tags such as `[sighs]` alone. A missing or malformed stage line counts as `none`.

The filter (`createStageLineFilter({ onSignals, say })`) works on any split of the tokens. It holds text back only while the start of the reply could still become `[signals:`; a reply that starts with normal text or an audio tag is spoken at once. A stage line ends at the first `]`; text after it on the same line is spoken. A malformed stage line (bad format, newline before `]`, more than 200 characters) is dropped, counts as `none`, and is never spoken. Names that are not model signals are dropped, so a model cannot report `interrupted` or `silence`. `onSignals` is called once per reply, and the filter's `say(token, last)` fits the `say` of a `Conversation`.

`src/call/mood.js` is a set of pure functions that turn signals into the next mood:

| Signal | Effect | Reported by |
|---|---|---|
| `apology` | −1 | model |
| `empathy` | −1 | model |
| `asked_question` | −1 | model |
| `restated_problem` | −2 | model |
| `ownership` | −2 | model |
| `concrete_step` | −2 | model |
| `policy_recital` | +1 | model |
| `off_topic` | +1 | model |
| `told_to_calm_down` | +2 | model |
| `hold_or_transfer` | +2 | model |
| `dismissive` | +2 | model |
| `blamed_customer` | +3 | model |
| `rude` | +3 | model |
| `interrupted` | +1 | server |
| `silence` | +1 | server |

Rules:

- The change per turn is limited to three points in either direction.
- The same calming signal counts at most twice per call. Saying sorry ten times does not help.
- A signal that appears twice in one turn counts once. Names the table does not know are ignored. Server signals go into the same list as the model's signals for the turn they belong to.
- Outcomes: `resolved` when the mood is 2 or lower and at least one `concrete_step` was counted; `walked_out` at 10; `timeout` when the time budget ends first: by default after eight customer turns or 150 seconds, both parameters of `outcome()`. `resolved` and `walked_out` win over `timeout`.

The current mood is passed to the model as a short stage note next to the caller's words, so the customer's tone follows the number. Because the state lives in code it can be unit-tested, and a caller cannot reset it by telling the model to calm down.

## Components

| Path | Role | Status |
|---|---|---|
| `src/server.js`, `src/app.js` | Startup, HTTP and WebSocket routes (`/twiml`, `/ws`, `/health`), graceful shutdown on `SIGTERM` | exists |
| `src/config.js` | The one place that reads environment variables | exists |
| `src/twiml.js` | TwiML answer for an incoming call | exists, single voice |
| `src/relay.js` | ConversationRelay protocol for one call | exists |
| `src/agent.js` | `Conversation`: streaming, tool loop, interruption handling for one character | exists |
| `src/log.js` | Content-free logging helpers | exists, basic |
| `src/tools/` | Example tool from the foundation; no character uses it | exists |
| `scripts/chat.js` | The same conversation logic in the terminal, without a phone | exists |
| `src/call/session.js` | Phases of a call, which character speaks, timers | planned |
| `src/call/stage-line.js` | Stream filter for the stage line | exists |
| `src/call/mood.js` | Mood rules | exists |
| `src/characters/` | System prompts and fixed lines per character, see [characters.md](characters.md) | exists: supervisor, customer one |
| `src/scenarios/` | What the customer is upset about, starting mood, difficulty | exists: late delivery |
| `src/call/signals.js` | The signals the customer may report and what each means | exists |
| `src/llm/` | Model client behind one interface; adapter for OpenAI-compatible APIs | planned |
| `src/memory/store.js` | What we remember about a caller between calls | planned |
| `src/security/twilio-signature.js` | Signature check for `/twiml` and `/ws` | planned |
| `src/limits.js` | Call duration, concurrency and budgets | planned |
| `src/metrics.js` | Latency per turn, p50 and p95 | planned |
| `render.yaml`, `.github/workflows/keepalive.yml` | Render Blueprint (alternative to the Railway setup) and a keep-awake ping, see [deploy.md](deploy.md) | exists |
| `sim/` | Simulator of the Twilio side of the protocol, for calls without a phone. A development tool, not imported by `src/` | exists |
| `eval/` | Scripted callers and a scoring rubric for the characters | planned |

## Model access

_Status: planned. Today `Conversation` calls the Anthropic SDK directly._

`Conversation` talks to a small client interface: start a streaming request, receive text deltas, get the final message, abort. `src/llm/` provides that interface for any OpenAI-compatible chat completions API and for the Anthropic API. Provider, endpoint and model are configuration. A second provider can be configured as a fallback for rate-limit and server errors that occur before the first token.

In a call the model is chosen for time to first token. The reply is streamed to Twilio token by token; nothing waits for the full reply.

## Memory

_Status: planned._

Callers are recognised by a keyed hash (HMAC-SHA256) of their phone number. The number itself is never stored. Per caller we keep numbers only: how many shifts, the level reached, and per shift the scenario, the outcome, the mood at start and end, the signals counted and the last tip. No recordings and no transcripts. Entries older than 90 days are deleted. If the store is unreachable, the call runs without memory.

## Security and privacy

- **Signature (planned).** Twilio signs its webhook and its WebSocket handshake (`X-Twilio-Signature`). Requests without a valid signature will be rejected once enforcement is switched on.
- **Logs (exists).** Nothing the caller or a character said and no phone numbers. Errors are logged by type and status code, never with their message, because a message can quote the request. A test runs a call with marker strings and fails if any of them shows up in the logs. Structured events and the caller hash are planned.
- **Secrets.** Only in `.env` locally and in the host's environment settings.

## Limits

_Status: planned._

A public phone number invites abuse, and every minute of a call costs Twilio credit. Before ConversationRelay starts, `/twiml` checks: concurrent calls, calls per caller and day, minutes per day, and a total budget of minutes. Over the limit, the call is answered with a short spoken sentence once and rejected without charge after that. Inside a call a timer enforces the maximum duration; the character says a closing line before the server ends the call.

## Latency

_Status: planned. Today replies are streamed, but nothing is measured._

Each turn is measured from the final `prompt` message to the first `text` token sent back. The server keeps p50 and p95 over recent turns and logs them at the end of every call. The target is a p50 below 1.5 seconds.

## Testing

_Status: unit and protocol tests exist for the foundation, and the simulator exists. Simulated silence and scenario tests are planned._

- **Unit tests** for the conversation logic with a scripted model, for the mood rules and the stage-line filter.
- **Protocol tests** that run a call over a real WebSocket against the server.
- **Simulated calls** with `sim/`, including interruptions, silence and hang-ups, also used to measure latency. The simulator rejects messages that Twilio would reject, so a wrong field shows up in a test and not as silence on the phone.
- **Scenario tests** in `eval/`: scripted callers play against the characters, and each call is scored against a fixed rubric.

None of the first three needs an API key or a Twilio account.
