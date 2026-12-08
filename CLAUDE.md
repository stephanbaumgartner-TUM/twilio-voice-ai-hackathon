# Projektkontext für Claude-Sitzungen

Wir bauen zu zweit einen Voice-AI-Agenten für den Twilio Voice AI Hackathon (Devpost, Abgabe 25.01.2027 17:00 PT). Dieses Repo ist öffentlich und Teil der Abgabe.

## Zuerst lesen

- [docs/PROJEKT.md](docs/PROJEKT.md): aktueller Stand, offene Entscheidungen, Aufgaben, wer woran arbeitet. **Das ist die gemeinsame Arbeitsgrundlage.**
- [docs/HACKATHON.md](docs/HACKATHON.md): Regeln, Fristen, Bewertungskriterien, Abgabe-Checkliste (mit Quellen).
- [README.md](README.md): Architektur, Setup, Befehle.

## Arbeitsweise

- Am Ende jeder Sitzung `docs/PROJEKT.md` aktualisieren: erledigte Aufgaben abhaken, neue Entscheidungen eintragen, einen Eintrag im Logbuch ergänzen. Die andere Person (und ihre Claude-Sitzung) kennt nur, was dort und im Git steht.
- Nicht direkt auf `main` arbeiten: Feature-Branch, Pull Request, die andere Person schaut drüber.
- Vor jedem Commit: `npm test` und `npm run typecheck`.

## Sprache

- Code, Kommentare, Commits, README und alles, was die Jury sieht: **Englisch** (laut Regeln müssen Abgabematerialien englisch sein).
- Arbeitsdokumente unter `docs/` und diese Datei: Deutsch.

## Geheimnisse

Das Repo ist öffentlich. Niemals committen: API-Keys, Twilio Auth Token oder Account SID, Telefonnummern von Privatpersonen, Devpost-Einladungslinks. Secrets gehören in `.env` (steht in `.gitignore`).

## Technische Leitplanken

- Die Persona (`src/persona.js`) und die Tools (`src/tools/`) sind die Stellen, an denen der Agent Gestalt annimmt. `src/agent.js` und `src/relay.js` sind die Infrastruktur darunter.
- Alles, was der Agent sagt, wird vorgelesen: kurze Sätze, kein Markdown, Zahlen ausgeschrieben. Latenz bis zum ersten Wort ist ein Bewertungskriterium.
- Der Gesprächsverlauf in `src/agent.js` bleibt append-only. Frühere Nachrichten, System-Prompt oder Tool-Liste während eines Anrufs zu ändern macht die Thinking-Blöcke der Claude-API ungültig. Einzige Ausnahme: die jüngste Antwort wird bei einer Unterbrechung auf das Gehörte gekürzt.
- Rollen im Verlauf müssen abwechseln (user/assistant); auf jeden `tool_use` muss direkt das `tool_result` folgen. Die Tests in `test/agent.test.js` sichern das ab.
- Prompt- und Tool-Änderungen zuerst mit `npm run chat` ausprobieren, erst danach anrufen (spart Twilio-Guthaben).
- Bei Fragen zur Claude-API oder zu ConversationRelay die offizielle Doku lesen statt aus dem Gedächtnis zu arbeiten: [WebSocket-Nachrichten](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages), [TwiML-Attribute](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay).
