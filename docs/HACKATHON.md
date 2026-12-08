# Twilio Voice AI Hackathon – Fakten

Stand: 08.12.2026, aus den offiziellen Devpost-Seiten übernommen ([Übersicht](https://twilio.devpost.com/), [Regeln](https://twilio.devpost.com/rules), [Ressourcen](https://twilio.devpost.com/resources), [FAQ](https://twilio.devpost.com/details/faqs)). Die Regeln wurden zuletzt am 07.12.2026 geändert; vor der Abgabe noch einmal gegenlesen. Maßgeblich sind immer die offiziellen Regeln, nicht diese Zusammenfassung.

## Termine

| Was | Wann (Pacific Time) | Deutsche Zeit (MEZ) |
|---|---|---|
| Abgabezeitraum | 01.12.2026 09:00 – **25.01.2027 17:00** | Ende: **26.01.2027 02:00** |
| Promo-Code beantragen bis | 22.01.2027 12:00 | 22.01.2027 21:00 |
| Promo-Codes verfallen | 25.01.2027 17:00 | 26.01.2027 02:00 |
| Bewertung durch die Jury | 04.02.2027 09:00 – 16.02.2027 17:00 | bis 17.02.2027 02:00 |
| Bekanntgabe der Gewinner | 19.02.2027 14:00 | 19.02.2027 23:00 |

Zwischen 23.12. und 04.01. werden keine Promo-Codes verschickt (sonst ca. 3 Werktage). Wer vor Weihnachten bauen will, beantragt bis etwa 20.12.

## Aufgabe

Ein interaktiver Voice-AI-Agent in Echtzeit, gebaut mit **Conversation Relay** oder **Agent Connect** (empfohlen), alternativ Media Streams oder Elastic SIP Trunking. Das LLM ist frei wählbar. Eine von zwei Kategorien:

- **Track 1 – The Voice AI Agent:** Agent oder Telefon-Hotline, die echte Arbeit erledigt (z. B. Disponent, Buchungs- oder Support-Hotline, Workflow, der mit einem Anruf beginnt). Hinweis der Veranstalter: „big work, not small talk“, Tool-Calling, robust gegen Unterbrechungen und Themenwechsel.
- **Track 2 – The Voice-First NPC:** Persona oder Figur, die am Telefon lebendig wird und auf den Anrufer reagiert (z. B. interaktives Rätsel, Abenteuer-Erzähler, historische Figur). Hinweis: improvisiert, erinnert sich an frühere Gespräche, fällt nie aus der Rolle; die Stimmenwahl zählt.

## Preise

Insgesamt 30.000 USD: je Track 7.500 USD (1. Platz) und 3.000 USD (2. Platz), dazu sechs Honorable Mentions à 1.500 USD.

## Bewertung

Stufe 1 (bestanden/nicht bestanden): passt das Projekt zum Thema und nutzt es die geforderten Twilio-Produkte sinnvoll? Stufe 2: fünf **gleich gewichtete** Kriterien.

| Kriterium | Worauf die Jury schaut |
|---|---|
| Technological Implementation | Nutzung von Conversation Relay o. Ä.; Umgang mit Echtzeit-Sprache, Unterbrechungen, Latenz; funktionierende, nicht-triviale Implementierung; wirksam eingebundenes KI-Modell |
| Design | Fühlt sich der Anruf natürlich an? Klare Sprecherwechsel, passende Stimme, saubere Fehlerbehandlung, mehr als ein Proof of Concept |
| Potential Impact | Löst es ein echtes Problem für eine konkrete Zielgruppe oder schafft es ein Erlebnis, für das man wieder anruft? Zeigt die Demo das? |
| Innovation/Idea | Kreativ und originell, mehr als ein Standard-Support-Bot |
| Presentation | Video zeigt einen echten Anruf von Anfang bis Ende und erklärt, was der Agent tut, für wen, und wie Twilio ihn antreibt |

Bei Gleichstand entscheidet das jeweils zuerst genannte Kriterium. Die Jury muss das Projekt nicht selbst testen und darf allein nach Text und Video urteilen.

## Abgabe-Checkliste

- [ ] Funktionierender Voice-Agent (Conversation Relay, Agent Connect, Media Streams oder Elastic SIP Trunking)
- [ ] Textbeschreibung: Was tut der Agent, für wen, wie nutzt er Twilio?
- [ ] Öffentliches Repo (GitHub/GitLab/Bitbucket) mit allem Code und einer Anleitung; Open-Source-Lizenz, die oben auf der Repo-Seite im „About“-Bereich erkannt wird
- [ ] Demo-Video unter 3 Minuten, öffentlich auf YouTube, englisch oder mit englischen Untertiteln; zeigt einen echten Anruf (keine Mockups, kein vorab aufgenommenes Audio); keine fremden Marken oder urheberrechtlich geschützte Musik
- [ ] Telefonnummer, die die Jury anrufen kann, oder ein Auslöser für einen ausgehenden Anruf (ggf. mit Zugangsdaten)
- [ ] Optional: Architektur-Beschreibung (Twilio-Voice-Stack ↔ KI-Backend ↔ Tools)
- [ ] Alles auf Englisch
- [ ] Projekt bleibt bis zum Ende der Bewertung (16.02.2027) kostenlos und ohne Einschränkung erreichbar
- [ ] Eine Person reicht als „Representative“ für das Team ein

Tipps der Veranstalter fürs Video: in den ersten 10–15 Sekunden einen funktionierenden Anruf zeigen, vorher ein kurzes Skript schreiben, Setup und Wartezeiten herausschneiden, die Teamgeschichte in den Text statt ins Video.

## Regeln, die uns betreffen

- **Neu oder deutlich verändert:** Das Projekt muss im Abgabezeitraum neu entstanden oder wesentlich weiterentwickelt worden sein.
- **Fremder Code:** Open-Source-Bausteine sind erlaubt, wenn die Lizenzen eingehalten werden und die Abgabe darauf aufbaut und sie erweitert. Die Starter-Kits stellt Twilio ausdrücklich bereit.
- **Drittanbieter-APIs und -Daten:** nur mit Nutzungsrecht gemäß deren Bedingungen.
- **Teams:** erlaubt; eine Person vertritt das Team und erhält im Gewinnfall das Preisgeld zur Aufteilung.
- **Teilnahme:** volljährig, alle Länder außer den üblichen Ausnahmen (u. a. Brasilien, Québec, Russland, sanktionierte Länder).
- **Nach der Frist** bis zur Bekanntgabe der Gewinner (19.02.2027) nichts mehr ändern: weder Devpost-Abgabe noch Video, Repo oder die laufende Anwendung. Änderungen in dieser Zeit können die Preisberechtigung kosten. Wer weiterbauen will, arbeitet in einem Fork.
- **KI-Werkzeuge** sind laut FAQ ausdrücklich willkommen (Coding-Assistenten, Texte, Video-Erzählstimme). Nicht erwünscht: KI-generierte Projektnamen, vage Beschreibungen, vorgetäuschte Funktionen.

## Twilio-Konto und Kosten

- Der kostenlose Testaccount (läuft 30 Tage, 75 Gesprächsminuten) kann **kein** Conversation Relay und kein Agent Connect. Dafür muss das Konto hochgestuft werden.
- Dafür gibt es pro Teilnehmer einen Promo-Code über 25 USD (Formular auf der [Ressourcen-Seite](https://twilio.devpost.com/resources), solange der Vorrat reicht); er reicht laut FAQ für über 300 Gesprächsminuten. Einlösen: Twilio Console → Billing → Add funds → Redeem promo code.
- Im Formular den Track nennen und die Idee in 1–2 klaren Sätzen beschreiben; zu kurze oder themenfremde Angaben können abgelehnt werden. Wer schon ein hochgestuftes Konto hat, gibt das im Formular an und trägt die Account SID ein; das Guthaben wird dann innerhalb von 3 Werktagen manuell gutgeschrieben.
- Eine Twilio-Telefonnummer ist nötig. In den USA und Kanada ist der erste Monat für lokale und gebührenfreie Nummern kostenlos; andere Länder siehe [Preisliste](https://www.twilio.com/en-us/voice/pricing/us).
- Der Code deckt nur Twilio-Kosten. LLM- und Hosting-Kosten tragen wir selbst.
- Spartipps der Veranstalter: lokal entwickeln (Tunnel wie ngrok), Logik zuerst als Text testen, Testanrufe kurz halten, über das [Voice JavaScript SDK](https://www.twilio.com/en-us/blog/developers/tutorials/product/voice-ai-conversationrelay-twilio-voice-sdk) aus dem Browser anrufen (günstiger, und die Jury kann dieselbe Seite nutzen), [Usage Triggers](https://www.twilio.com/docs/usage/api/usage-trigger) als Kostenwarnung einrichten.
- Öffentliche Demo-Nummern werden missbraucht: [Anti-Fraud-Leitfaden](https://www.twilio.com/docs/usage/anti-fraud-developer-guide), [Fallstudie](https://www.twilio.com/en-us/blog/developers/best-practices/secure-voice-agent-demos).

## Hilfe

- [Twilio Discord](https://discord.gg/bss29kMnG2): Fragen an die Developer Evangelists, Teamsuche.
- Office Hours im Discord (werden aufgezeichnet). Für uns passend: **Mo 21.12.2026** und **Mo 18.01.2027**, jeweils 15:00–16:00 MEZ (EMEA). Außerdem Do 21.01.2027, 21:00–22:00 MEZ (NAMER/Global).

## Material

- Conversation Relay: [Onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding), [Doku](https://www.twilio.com/docs/voice/conversationrelay), [WebSocket-Nachrichten](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages), [Stimmen und Sprachen](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration)
- Unser Ausgangspunkt: [Anthropic-Starter](https://github.com/pkamp3/cr-anthropic-demo/tree/step4-tool-calling), dazu die Tutorials [Teil 1: Verbinden](https://www.twilio.com/en-us/blog/integrate-anthropic-twilio-voice-using-conversationrelay), [Teil 2: Streaming und Unterbrechungen](https://www.twilio.com/en-us/blog/anthropic-conversationrelay-token-streaming-interruptions-javascript), [Teil 3: Tool Calling](https://www.twilio.com/en-us/blog/developers/tutorials/product/function-calling-twilio-voice-anthropic-claude-integration)
- Überblick über die vier Bauweisen: [Getting Started with Voice AI on Twilio](https://www.twilio.com/en-us/blog/developers/tutorials/building-blocks/getting-started-voice-ai)
- Ideen zum Ausbauen: [mehrsprachiges Conversation Relay](https://github.com/kaustavdm/level-up-multilingual-conversational-relay), [Gedächtnis über Gespräche hinweg](https://github.com/kuroxx/conversational-agent-memory), [Voice-Agent mit Guardrails und Übergabe an Menschen](https://www.twilio.com/en-us/blog/developers/tutorials/integrations/blueprint-voice-ai-agent-guardrails-twilio-aws)

## Quellenlage

Alle Angaben stammen aus den vier offiziellen Devpost-Seiten des Veranstalters (eine Quelle, vier Seiten, am 08.12.2026 direkt abgerufen). Frist, Preisgeld und die zwei Tracks decken sich mit unabhängigen Zusammenfassungen ([aicontest.info](https://aicontest.info/contest/twilio-voice-ai-hackathon/), [Devpost auf X](https://x.com/devpost/status/2127811211748122654)). Für Details wie Bewertungskriterien und Abgabepflichten gibt es naturgemäß nur die offizielle Quelle.
