# Demo video script

> Shooting script for the Devpost video: under three minutes, in English, with a real phone call, no third-party brands and no music without a cleared licence. Nils records it in one afternoon. The call is live, not pre-recorded audio; only the caller's lines are prepared. Placeholders in square brackets are filled in after the recording.

**Length:** 2:40 in total (the cuts below take two real calls together, about four and a half minutes with the rewind included, down to 2:00 of call and 0:40 of text, report and architecture). The limit is three minutes; 2:50 is our own ceiling.

## Before recording

1. Deploy `main` and check `/health`. Make the call from a number in `TEAM_TEST_NUMBERS`, so that `/live?team=<TEAM_VIEW_TOKEN>` shows exactly this call.
2. Start with a fresh caller: ask Ruth "forget me" (or press star) at the start of a test call, so the take begins as a first shift with Dana.
3. Rehearse once with `npm run sim -- sim/scripts/video-call.json` against a local server (see "Caller lines" below). It costs no Twilio credit. It plays lines 1 to 4 only; the rewind is rehearsed by hand in `npm run sim` (answer the offer with "Yes.", wait two seconds, then say line 5).
4. Do the real take. If Dana's mood ends anywhere but `resolved`, take it again. Each take uses some of the promotional Twilio credit, so rehearse in the simulator, not on the phone.
5. In the first call, say yes to the rewind offer and answer the replayed moment with the prepared retry line (1:35–1:50). The rewind is on by default (`REWIND=on`); check that it is not switched off in the host's settings.
6. Right after the first call, make the second call (2:00–2:15) from the same number. It must be the next call from that number, so that Ruth remembers it.

## Recording setup

- **Picture:** screen recording of the browser at 1920 x 1080. Left two thirds: `/live?team=<TEAM_VIEW_TOKEN>` with the mood curve. Right third: a phone on speaker, or a picture of the phone, with the call timer visible. The shift report (`/shift/<code>`) and the architecture diagram get their own full-screen shots.
- **Sound:** record the call from the phone, not from the room. On a Mac, take the call on the iPhone through the Mac (Continuity), and record the system audio with the screen recording. Otherwise record the phone's line out, or put the phone on speaker in a quiet room with an external microphone close to it. Record the caller's voice on the same track, so the turns stay in sync.
- **No music**, or only a track whose licence allows it. Silence under the architecture shot is fine.
- **Cut:** the ring tone, the pauses while the caller thinks, and the tail after the shift code. Never cut inside a character's reply, the replayed line and the verdict included: the time to the first word is part of what the jury judges. Keep at least one pause between a caller's line and Dana's answer uncut, so the speed is visible.

## Timeline

| Time | Picture | Sound | Text on screen |
|---|---|---|---|
| 0:00–0:15 | `/live` mood curve, empty, then the first point at seven. Phone on the right, call running. | Ruth's greeting, cut after "Upset customer on line two". Dana bursts in: "Finally, a human! I paid for express delivery nine days ago…" | none |
| 0:15–0:25 | Full screen: the line in white on dark. | Dana's line fades out under it. | "You are the support agent. The AI is the angry customer. A practice line for anyone who handles upset people on the phone." |
| 0:25–0:45 | `/live`: the curve rises after caller line 1. | Caller line 1. Dana's sharper answer. | "Wrong move: policy talk." |
| 0:45–1:05 | `/live`: the curve drops two points. | Caller line 2: the apology that repeats her problem. Dana softens. | "Turning point: listen, then say it back." |
| 1:05–1:20 | `/live`: the curve keeps dropping. | Caller lines 3 and 4: ownership, then the concrete plan and the refund. Dana's resolved line: "Okay. I'll take it…" | "Mood is computed by the server, not the model." |
| 1:20–1:35 | `/live`, curve at its end. Then the phone. | Ruth's debrief, cut to about twelve seconds, then her offer: "Want to practise the moment it slipped? The customer will say that line again. Say yes, or press one." The caller: "Yes." | "Ruth names the moment that slipped." |
| 1:35–1:50 | `/live`: a purple diamond appears at round one, below the first try. | Dana says her opening line again, whole. Caller line 5, the retry. Dana's softer answer. Ruth's verdict starts: "Much better. That answer landed where the first one didn't." (it may run into the next shot). | "Rewind: same moment, second try." |
| 1:50–2:00 | Full screen: `/shift/<code>` with the curve, the diamond, the line "Rewind of round 1. First try: angrier by [n]. Second try: calmer by [n]. The second try went better." (numbers filled in from the take), the techniques per round and the tip. | The end of Ruth's verdict, then "Your shift code is …" (or silence). | "Your shift report." |
| 2:00–2:15 | Phone, second call. | Ruth: "Back for your second shift? You nailed your last shift. Remember: … A new customer is on line two." Walter's first line, then cut. | "She remembers you. Level two: Walter." |
| 2:15–2:35 | Architecture diagram (below), the boxes appearing one by one. | Voice-over (Nils), about fifty words. | Box labels only. |
| 2:35–2:40 | End card. | none | Project name, the phone number [number], "Call it."  |

Sum of the time stamps: 15 + 10 + 20 + 20 + 15 + 15 + 15 + 10 + 15 + 20 + 5 = 160 seconds, which is 2:40.

## Caller lines

Said by the caller in this order. They are written to cause the arc in the timeline: one mistake that makes it worse, a turning point, then a plan.

1. "Okay. Our system shows the order as in transit, so it should arrive soon."
2. "You're right, I'm sorry. You paid for express delivery nine days ago, it's a birthday present for your sister on Saturday, and nobody answered your two emails. That's on us."
3. "I'm going to fix this myself. I'm sending a new lemon tree today by express delivery, at no cost to you, and it arrives on Friday."
4. "And I'm refunding the express fee right now. I'll call you tomorrow morning with the new tracking number."

After line 4 the shift is resolved and Ruth takes over; the caller listens to the debrief and the offer, then says "Yes." and answers the replayed moment with line 5. The replayed moment is round one (the round that got worse), so Dana says her opening line again.

5. "I'm sorry. You paid for express delivery nine days ago and the tree still isn't here. I'm sending a new one today, free of charge."

Line 5 is the rewind's retry: an apology, her problem said back, one concrete step. The rewind is practice only: it changes neither the shift's result nor the curve of the first try. The report page and `/live` show it as a second marker.

Lines 1 to 4 are in `sim/scripts/video-call.json`, which stays as it was: the debrief's length is not known in advance, so a fixed pause before "Yes." would be a guess, and the rewind offer only comes when the shift had a worst round. Line 5 is said live. To see the rewind work without a phone, run `npm run sim -- --fake sim/scripts/rewind.json`. On 10 December they were played five times in the simulator against the real model (gemini-3.5-flash-lite, minimal reasoning effort). All five ended with the outcome `resolved` after four caller turns. In each one Dana pushed back on line 1 and softened on line 2. The time to her first word was around 0.6 seconds, with single replies up to 3.4 seconds. A sixth call from the same simulated number got Ruth's returning greeting and Walter, as in the 2:00–2:15 shot. The rewind (1:35–1:50) has been played only against the simulator's stand-in model and in tests, never against the real model or on a phone, so the first real take is also its first real check.

## Voice-over for the architecture (2:15–2:35)

> "A Twilio number connects the call to ConversationRelay. It turns speech into text, and our replies into two ElevenLabs voices. Our server streams every reply as it is written. A mood engine in code decides how the customer feels, so nobody can talk the model out of it. The model is a free Gemini tier."

Diagram, left to right: **Phone** → **Twilio Voice number** → **ConversationRelay** (speech to text, two voices) ⇄ WebSocket ⇄ **Our server** (Ruth and Dana, each with her own conversation; mood engine; shift report) → **Model** (free tier). Under the server: **/live and /shift pages** in the browser.

## Subtitles

English subtitles, one line per block. Fill in the bracketed lines from the recording before export.

```
RUTH: Hey, new hire, I'm Ruth, your shift lead. Upset customer on line two.
DANA: Finally, a human! I paid for express delivery nine days ago, and my sister's birthday present still hasn't shown up.
YOU: Okay. Our system shows the order as in transit, so it should arrive soon.
DANA: [her reply]
YOU: You're right, I'm sorry. You paid for express delivery nine days ago, it's a birthday present for your sister on Saturday, and nobody answered your two emails. That's on us.
DANA: [her reply]
YOU: I'm going to fix this myself. I'm sending a new lemon tree today by express delivery, at no cost to you, and it arrives on Friday.
DANA: [her reply]
YOU: And I'm refunding the express fee right now. I'll call you tomorrow morning with the new tracking number.
DANA: Okay. I'll take it. Thank you, honestly, that's the first good news all week.
RUTH: [the debrief, as cut]
RUTH: Want to practise the moment it slipped? The customer will say that line again. Say yes, or press one.
YOU: Yes.
DANA: Finally, a human! I paid for express delivery nine days ago, and my sister's birthday present still hasn't shown up.
YOU: I'm sorry. You paid for express delivery nine days ago and the tree still isn't here. I'm sending a new one today, free of charge.
DANA: [her reply]
RUTH: Much better. That answer landed where the first one didn't.
RUTH: Your shift code is [code].
RUTH: Back for your second shift? You nailed your last shift. Remember: [tip]. A new customer is on line two.
WALTER: [his first line]
```
