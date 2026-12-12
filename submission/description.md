# Devpost description (draft)

> Draft for the Devpost form. The project name is still open and is chosen by the team. Paragraphs marked **TEAM** are written by Stephan and Nils themselves. Every number below is sourced in the pull request that added or last changed it.

## One sentence

Call a phone number, become a support agent on your first shift, and calm down an upset AI customer who reacts to every word you say.

## What it does

Most voice agents answer the caller. This one turns the roles around: **you** are the support agent, and the AI is an upset customer. It is a practice line for anyone who handles angry people on the phone, and for support teams who want to train without a real customer at stake. It runs over a normal phone call: Twilio ConversationRelay turns speech into text and our characters' replies into two distinct voices.

A shift supervisor puts the customer through. She reacts to how you treat her: listening, ownership and a concrete plan calm her down; blame, policy talk or "please calm down" make it worse. When she is satisfied, walks out, or time is up, the supervisor debriefs you, gives one tip, and reads out a four-digit code for a page with your mood curve. A live page draws the curve during the call.

Then the supervisor offers a **rewind**: say yes, and the customer says the line you answered worst once more. You answer again, the supervisor compares the two tries, and the report page and the live page mark the second try next to the first. It is practice only: it never changes the shift's result. Along the way the supervisor whispers a tip when a call gets stuck, and a caller who phones again is recognised and meets a harder customer.

## Inspiration

**TEAM:** _Why we built this, in our own words. Stephan and Nils fill this in._

## How we built it

- **Twilio ConversationRelay** handles speech recognition, text-to-speech and turn-taking. Our Node.js server answers `/twiml` with `<Connect><ConversationRelay>` and talks to Twilio over one WebSocket per call.
- **Two characters, two voices.** The supervisor and the customer each have their own conversation, system prompt and ElevenLabs voice, declared as two `<Language>` elements. Every reply sets `lang`, which picks the voice.
- **Streaming.** Model tokens go to Twilio as they arrive, so speech starts before the reply is finished. When the caller interrupts, generation stops and the history keeps only what the caller heard.
- **A mood engine in code, not in the prompt.** Before each reply, the customer model names which of 13 signals your last turn showed (apology, ownership, concrete step, blame, and so on). The server turns those signals into her mood with fixed rules, so no caller can talk the model into a better mood.
- **A rewind built from the history.** After the debrief the server copies the customer's conversation up to the worst round into a new one, replays her line, scores the second answer with the same mood rules and compares the two changes. The original conversation and the shift's result stay untouched. The comparison comes from numbers, not from the model.
- **A short, robust flow.** A call reaches the debrief within about two and a half minutes. Silence, mumbling and hang-ups are handled in role.
- **Your own cases.** A support team can drop its own scenario as a JSON file. The file's text reaches the model only as quoted data after the character's rules.
- **Protection.** Twilio signature checks and per-caller, per-day and total minute budgets protect the credit. Logs never contain what was said or a phone number.
- **A voice that follows the mood** (written, tested, switched off for now). The customer's voice can speak faster and less steadily when her mood is high and slower and calmer when it is low, chosen by the server from the same mood number. It stays off until we have tried it on a real phone, because we have not yet confirmed that Twilio accepts the extra voice settings.
- **Free model tier** through an OpenAI-compatible adapter; the provider is a configuration choice.

## Challenges we ran into

Keeping the time to the first word low on a free model tier. In our automated evaluation the median time to the first token was 621 ms, but the slowest replies took over five seconds, so we added timeouts and fallback lines that stay in role.

Keeping the customer alive but the score fair: the model plays her, the server decides her mood.

## Accomplishments that we're proud of

- 647 automated tests (counted with `npm test` on the LEG-77 pull request), including a simulator of the Twilio side of a call, so most changes are tested without a phone call.
- An automated live evaluation: seven scripted callers, from polished to rude to a jailbreaker, call the characters and a judge model scores each conversation; one of them slips on purpose and takes the rewind. The last full run, before the seventh caller was added, averaged 4.77 out of 5.
- The service runs at zero cost.

## What we learned

**TEAM:** _One or two things each of us learned._

Writing for the ear is different: every line is read aloud, so the characters speak in short sentences with numbers written out.

## What's next

More customers with their own temperament and more cases of our own, a phone test of the mood voice, and a rewind that can be repeated within one shift.

## How we used AI tools

AI coding assistants (Claude Code) wrote and reviewed much of the code under our direction.

## Built with

Twilio Voice, Twilio ConversationRelay, ElevenLabs voices (through ConversationRelay), Node.js, Fastify, WebSockets, Server-Sent Events, Gemini (free tier, OpenAI-compatible API), libSQL, pino, GitHub Actions, Railway
