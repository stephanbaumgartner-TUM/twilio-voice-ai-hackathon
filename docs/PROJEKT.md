# Projekt – Arbeitsdokument

Gemeinsamer Stand für uns beide und für jede Claude-Sitzung. Wer etwas entscheidet, erledigt oder herausfindet, trägt es hier ein. Fakten zum Hackathon stehen in [HACKATHON.md](HACKATHON.md), Technik im [README](../README.md).

## Stand (08.12.2026)

Die technische Basis steht: ein Server, der Anrufe über Twilio Conversation Relay annimmt und mit Claude beantwortet, inklusive Streaming, Tool-Calling und Unterbrechungen.

Geprüft:

- 13 automatische Tests (Gesprächslogik mit simuliertem Modell, WebSocket-Protokoll, TwiML) laufen durch.
- Die Gesprächslogik wurde zusätzlich mit dem echten Anthropic-SDK gegen einen lokalen Fake-Endpunkt gefahren (Streaming, Tool-Runde, Abbruch).

**Noch nicht geprüft:** ein echter Anruf über Twilio und eine echte Anfrage an die Claude-API. Dafür fehlten Twilio-Konto und API-Key. Das ist der nächste Schritt.

## Offene Entscheidungen

| # | Frage | Optionen / Hinweise | Entschieden |
|---|---|---|---|
| 1 | Track und Idee | Track 1 (Agent, der Arbeit erledigt) oder Track 2 (Figur/NPC). Kriterien siehe HACKATHON.md | offen |
| 2 | Sprache und Stimme des Agenten | Jury sitzt bei Twilio (USA), Abgabe muss englisch sein → vermutlich Englisch. Stimme über `CR_TTS_PROVIDER`/`CR_VOICE` | offen |
| 3 | Modell und Latenz | Voreinstellung `claude-opus-5-5` mit `effort: low`. Mit echten Anrufen messen, wie lange es bis zum ersten Wort dauert; schnellere Alternative wäre z. B. `claude-haiku-5-5` (`ANTHROPIC_MODEL`) | offen |
| 4 | Hosting für die Bewertungsphase | Die Nummer muss bis 16.02.2027 erreichbar sein, also kein Laptop mit ngrok. Braucht einen Dienst mit WebSocket-Unterstützung und dauerhaft laufendem Prozess | offen |
| 5 | Wer reicht bei Devpost ein (Representative)? | Eine Person, erhält ggf. das Preisgeld zur Aufteilung | offen |

## Aufgaben

Wer eine Aufgabe übernimmt, schreibt den Namen dahinter.

### Einrichtung (nur von uns selbst machbar)

- [ ] Beide bei Devpost für den Hackathon registriert und im selben Team
- [ ] Promo-Code (25 USD) beantragt – möglichst vor dem 20.12., danach Pause bis 04.01. Das Formular fragt nach Track und 1–2 Sätzen zur Idee, Entscheidung 1 muss also zumindest grob stehen
- [ ] Twilio-Konto hochgestuft (sonst kein Conversation Relay) und Telefonnummer mit Voice gekauft
- [ ] Anthropic-API-Key vorhanden, lokal in `.env`
- [ ] Erster echter Anruf mit der Basis (Anleitung im README) – Ergebnis im Logbuch notieren
- [ ] Twilio Usage Trigger als Kostenwarnung eingerichtet
- [ ] Discord beigetreten; Office Hours Mo 21.12., 15:00 MEZ vormerken

### Produkt

- [ ] Idee und Track festlegen (Entscheidung 1)
- [ ] Persona, Begrüßung und System-Prompt in `src/persona.js`
- [ ] Tools für die eigentliche Aufgabe des Agenten in `src/tools/`
- [ ] Stimme auswählen und am Telefon probehören

### Technik

- [ ] `X-Twilio-Signature` für `/twiml` und `/ws` prüfen, damit nur Twilio den Server nutzen kann (Repo und Nummer sind öffentlich)
- [ ] Missbrauchsschutz: maximale Anrufdauer, maximale Zahl gleichzeitiger Anrufe
- [ ] Latenz messen (Zeit vom Ende der Anruferäußerung bis zum ersten Token) und Modell/Effort danach wählen
- [ ] Unterbrechungen am echten Anruf prüfen: Passt `utteranceUntilInterrupt` zum Modelltext, auch nach einer Tool-Runde? Einstellungen `interruptSensitivity`, `ignoreBackchannel`, `turnDetection` ausprobieren
- [ ] Auflegen bzw. Übergabe als Tool (Conversation-Relay-Nachricht `end`)
- [ ] Verhalten bei Schweigen des Anrufers
- [ ] Verbindungsabbrüche (`applicationReconnect`)
- [ ] Deployment (Entscheidung 4)
- [ ] Optional: Gedächtnis über mehrere Anrufe; Browser-Seite mit dem Voice JS SDK für günstige Testanrufe und die Jury; serverseitiger Refusal-Fallback der Claude-API

### Abgabe

Checkliste in [HACKATHON.md](HACKATHON.md#abgabe-checkliste). Für Video und Text mindestens die letzte Woche einplanen. Nach der Abgabe bis zum 19.02.2027 weder Repo noch laufende Anwendung ändern; Weiterarbeit nur in einem Fork.

## Entscheidungen

| Datum | Entscheidung | Begründung |
|---|---|---|
| 08.12.2026 | Bauweise: Conversation Relay + Claude, Node.js | Von Twilio empfohlen, schnellster Weg von einem Text-LLM zum Telefonagenten; Twilio stellt dafür einen Anthropic-Starter bereit |
| 08.12.2026 | Starter nicht 1:1 übernommen, sondern neu aufgebaut | Der Starter beantwortet Tool-Aufrufe ohne zweite Modellrunde und liest die Tool-Eingabe, bevor sie vollständig gestreamt ist; für mehr als die Demo reicht das nicht |
| 08.12.2026 | Signaturprüfung noch nicht eingebaut | Ohne echten Anruf nicht testbar; eine falsche Prüfung würde jeden Anruf abweisen. Steht als Aufgabe oben |

## Logbuch

### 08.12.2026 – Basis aufgesetzt (Claude-Sitzung)

- Offizielle Regeln, Ressourcen, FAQ und die Conversation-Relay-Doku gelesen und in HACKATHON.md zusammengefasst.
- Server, Gesprächslogik, Beispiel-Tool, Terminal-Chat und Tests angelegt.
- Offen geblieben: Die beiden lokalen Kontextdateien (Startprompt und Hackathon-Kontext) waren aus der Cloud-Sitzung nicht lesbar. Ihr Inhalt ist hier noch nicht eingeflossen. Falls sie eine Idee oder Vorgaben enthalten: hier eintragen (ohne private Daten, das Repo ist öffentlich).
