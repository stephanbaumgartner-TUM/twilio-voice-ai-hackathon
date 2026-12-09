// @ts-check
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { twilioSignature } from "./signature.js";
import { parseTwiml } from "./twiml.js";
import { errorDescription, messageProblem } from "./validate.js";

/**
 * One talk cycle of the server: its `text` messages up to the one with `last: true`.
 *
 * @typedef {object} Utterance
 * @property {string} text All tokens, concatenated.
 * @property {string | undefined} lang `lang` of the first token. Twilio ignores `lang` on later tokens.
 */

/**
 * The answer to one `say()`.
 *
 * @typedef {object} Reply
 * @property {string} text All tokens, concatenated.
 * @property {string | undefined} lang `lang` of the first token. Twilio ignores `lang` on later tokens.
 * @property {number | null} timeToFirstTokenMs From sending the prompt to the first token with text; `null` if there was none.
 * @property {boolean} interrupted Whether `interrupt()` was called while the reply was running.
 */

/**
 * @typedef {object} CallEnd
 * @property {"caller" | "server" | "connection" | "twiml"} by `caller`: hang-up. `server`: an `end` message.
 *   `connection`: the socket closed without one, or the call could not be set up.
 *   `twiml`: the TwiML never connected a WebSocket.
 * @property {string} [handoffData] From the `end` message.
 */

/**
 * @typedef {object} SetupResult
 * @property {boolean} relay Whether the TwiML connected the call to ConversationRelay (and a WebSocket is open).
 * @property {string} twiml The raw TwiML.
 * @property {string[]} verbs Elements the TwiML used, for example `Reject`.
 * @property {string} spoken Text of <Say> elements.
 * @property {string} [url] WebSocket URL from the TwiML, as served.
 * @property {string} [welcomeGreeting] What Twilio would speak before anything else.
 * @property {Record<string, string>[]} [languages] <Language> children: `code`, `voice`, `ttsProvider`, ...
 */

/**
 * A `say()` that is waiting for its answer.
 *
 * @typedef {object} PendingReply
 * @property {number} startedAt
 * @property {boolean} interrupted
 * @property {((token: string, textSoFar: string) => void) | undefined} onToken
 * @property {(reply: Reply) => void} resolve
 * @property {(error: Error) => void} reject
 */

/**
 * The talk cycle the server is in.
 *
 * @typedef {object} Talk
 * @property {string} text
 * @property {string | undefined} lang
 * @property {number | null} firstTokenAt
 * @property {PendingReply | null} reply The prompt this talk cycle answers. `null`: the server speaks on its own.
 */

/**
 * Plays the Twilio side of a ConversationRelay call against a running server:
 * the `/twiml` webhook, then the WebSocket with its `setup`, `prompt`,
 * `interrupt` and `dtmf` messages. There is no audio, the caller "speaks" text.
 * Protocol: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 *
 * Playback is not modelled: the simulator cannot know how much of a reply
 * Twilio would have spoken, so `interrupt()` is sent whenever it is called.
 */
export class SimulatedCall {
  /** Every message the server sent over the WebSocket, in order. @type {any[]} */
  received = [];
  /**
   * What the server said without being prompted, in order: an opening line,
   * a reaction to silence, a closing line. @type {Utterance[]}
   */
  unprompted = [];
  /**
   * Messages from the server that ConversationRelay would reject and not act
   * on, each with the reason. The simulator ignores them as well. @type {string[]}
   */
  protocolErrors = [];
  /** Things Twilio might not accept, where the documentation leaves room for doubt. @type {string[]} */
  warnings = [];
  /** `null` while the call is going on. @type {CallEnd | null} */
  ended = null;
  /** Resolves when the call is over: the WebSocket closed, or it was never opened. @type {Promise<void>} */
  closed;

  #options;
  /** @type {WebSocket | null} */
  #socket = null;
  /** Language the simulated speech recognition reports in `prompt` messages. */
  #language = "en-US";
  /** Languages the TwiML has text-to-speech settings for. @type {Set<string>} */
  #ttsLanguages = new Set();
  #dtmfDetection = false;
  /** @type {() => void} */
  #markClosed = () => {};
  /** @type {PendingReply | null} */
  #reply = null;
  /** @type {Talk | null} */
  #talk = null;
  /** How many entries of `unprompted` have been handed out by `nextUnprompted()`. */
  #unpromptedTaken = 0;
  /** @type {{ resolve: (utterance: Utterance) => void, reject: (error: Error) => void }[]} */
  #unpromptedWaiters = [];

  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl] Where the server listens.
   * @param {string} [options.from] Caller number. Fictional by default.
   * @param {string} [options.to] Dialed number. Fictional by default.
   * @param {string} [options.callSid]
   * @param {string} [options.authToken] When given, requests carry an `X-Twilio-Signature` made with it.
   * @param {string} [options.webhookSignatureUrl] The URL the `/twiml` request is signed for. Default: the URL it is sent to.
   *   Differs from it when a server behind a TLS-terminating proxy is reached over plain http.
   * @param {string} [options.wsSignatureUrl] The URL the WebSocket handshake is signed for.
   *   Twilio does not document which form it signs, so this is configurable. Default: the `wss://` URL from the TwiML.
   * @param {string} [options.spokenLanguage] What the caller speaks. Reported as `lang` of a prompt only when the
   *   TwiML asks for language detection (`transcriptionLanguage="multi"`). Default `en-US`.
   * @param {number} [options.setupTimeoutMs] Give up on a webhook or a handshake that gets no answer. Default 10 seconds.
   * @param {number} [options.closeDelayMs] How long this Twilio takes to close the socket after `end`. Default 0.
   */
  constructor(options = {}) {
    this.#options = {
      baseUrl: options.baseUrl ?? "http://127.0.0.1:8080",
      from: options.from ?? "+15555550100",
      to: options.to ?? "+15555550101",
      callSid: options.callSid ?? `CA${randomBytes(16).toString("hex")}`,
      authToken: options.authToken,
      webhookSignatureUrl: options.webhookSignatureUrl,
      wsSignatureUrl: options.wsSignatureUrl,
      spokenLanguage: options.spokenLanguage ?? "en-US",
      setupTimeoutMs: options.setupTimeoutMs ?? 10_000,
      closeDelayMs: options.closeDelayMs ?? 0,
    };
    this.closed = new Promise((resolve) => {
      this.#markClosed = resolve;
    });
  }

  get callSid() {
    return this.#options.callSid;
  }

  /**
   * Asks the server what to do with the call, then connects the WebSocket and
   * sends `setup`. Resolves with `relay: false` and no socket when the TwiML
   * is something else, such as `<Reject>` or `<Say>`.
   *
   * @returns {Promise<SetupResult>}
   */
  async setup() {
    try {
      return await this.#setup();
    } catch (error) {
      // Without a socket nothing else would ever end the call, and `hangup()` would wait forever.
      this.ended ??= { by: "connection" };
      this.#markClosed();
      throw error;
    }
  }

  /** @returns {Promise<SetupResult>} */
  async #setup() {
    const { baseUrl, from, to, callSid, authToken, webhookSignatureUrl, wsSignatureUrl, spokenLanguage, setupTimeoutMs } =
      this.#options;
    const webhookUrl = new URL("/twiml", baseUrl).href;
    // A subset of the parameters of Twilio's voice webhook.
    /** @type {Record<string, string>} */
    const form = {
      CallSid: callSid,
      AccountSid: "AC" + "0".repeat(32),
      From: from,
      To: to,
      Caller: from,
      Called: to,
      CallStatus: "ringing",
      Direction: "inbound",
      ApiVersion: "2010-04-01",
    };
    /** @type {Record<string, string>} */
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    if (authToken) headers["x-twilio-signature"] = twilioSignature(authToken, webhookSignatureUrl ?? webhookUrl, form);

    const response = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(setupTimeoutMs),
    }).catch((error) => {
      // fetch only says "fetch failed"; the reason, such as a refused connection, is in the cause.
      const reason = error?.cause?.code ?? error?.cause?.message ?? error?.message ?? String(error);
      throw new Error(`POST ${webhookUrl} failed: ${reason}`, { cause: error });
    });
    const twiml = await response.text();
    if (!response.ok) throw new Error(`POST ${webhookUrl} answered ${response.status}`);

    const parsed = parseTwiml(twiml);
    if (!parsed.relay) {
      this.ended = { by: "twiml" };
      this.#markClosed();
      return { relay: false, twiml, verbs: parsed.verbs, spoken: parsed.spoken };
    }

    const { url, welcomeGreeting, attributes, languages, parameters } = parsed.relay;
    // `transcriptionLanguage` overrides `language`, which defaults to en-US. With "multi" Twilio reports what it detected.
    const transcription = attributes.transcriptionLanguage || attributes.language || "en-US";
    this.#language = transcription === "multi" ? spokenLanguage : transcription;
    this.#ttsLanguages = new Set(
      [attributes.ttsLanguage || attributes.language || "en-US", ...languages.map((language) => language.code)].filter(
        Boolean,
      ),
    );
    this.#dtmfDetection = attributes.dtmfDetection === "true";

    /** @type {Record<string, string>} */
    const handshakeHeaders = {};
    if (authToken) handshakeHeaders["x-twilio-signature"] = twilioSignature(authToken, wsSignatureUrl ?? url);
    await this.#connect(connectableUrl(url, baseUrl), handshakeHeaders, setupTimeoutMs);
    this.#send({
      type: "setup",
      sessionId: "VX" + randomBytes(16).toString("hex"),
      accountSid: form.AccountSid,
      parentCallSid: "",
      callSid,
      from,
      to,
      forwardedFrom: "",
      callType: "PSTN",
      callerName: "",
      direction: "inbound",
      callStatus: "RINGING",
      customParameters: parameters,
    });
    return { relay: true, twiml, verbs: parsed.verbs, spoken: parsed.spoken, url, welcomeGreeting, languages };
  }

  /**
   * The caller says something. Resolves with the talk cycle the server starts
   * next, when that cycle ends with `last: true`. Something the server was
   * already saying on its own is not the reply; it ends up in `unprompted`.
   *
   * @param {string} text
   * @param {object} [options]
   * @param {(token: string, textSoFar: string) => void} [options.onToken] Called for every token of the reply as it arrives.
   * @param {number} [options.timeoutMs] Give up on a reply that does not finish. Default 60 seconds.
   * @returns {Promise<Reply>}
   */
  say(text, { onToken, timeoutMs = 60_000 } = {}) {
    if (this.#reply) return Promise.reject(new Error("The previous reply is not complete yet"));
    return new Promise((resolve, reject) => {
      this.#connected();
      /** @type {PendingReply} */
      const pending = {
        startedAt: performance.now(),
        interrupted: false,
        onToken,
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        // Nobody waits for this answer any more. If it is already coming in, it ends as unprompted speech.
        if (this.#reply === pending) this.#reply = null;
        if (this.#talk?.reply === pending) this.#talk.reply = null;
        reject(new Error(`No complete reply within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#reply = pending;
      this.#send({ type: "prompt", voicePrompt: text, lang: this.#language, last: true });
    });
  }

  /**
   * Resolves with the next thing the server says without being prompted. Each
   * entry of `unprompted` is handed out once, in order, also when it arrived
   * before this was called.
   *
   * @param {object} [options]
   * @param {number} [options.timeoutMs] Default 60 seconds.
   * @returns {Promise<Utterance>}
   */
  nextUnprompted({ timeoutMs = 60_000 } = {}) {
    const ready = this.unprompted[this.#unpromptedTaken];
    if (ready) {
      this.#unpromptedTaken++;
      return Promise.resolve(ready);
    }
    if (this.ended) return Promise.reject(new Error("The call has ended"));
    return new Promise((resolve, reject) => {
      this.#connected();
      const waiter = {
        resolve: (/** @type {Utterance} */ utterance) => {
          clearTimeout(timer);
          resolve(utterance);
        },
        reject: (/** @type {Error} */ error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.#unpromptedWaiters = this.#unpromptedWaiters.filter((other) => other !== waiter);
        reject(new Error(`The server said nothing on its own within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#unpromptedWaiters.push(waiter);
    });
  }

  /**
   * The caller talks over the server. A running `say()` still resolves when
   * the server ends the reply, with `interrupted: true`.
   *
   * @param {string} heardText The part of the reply that was played before the caller cut in.
   * @param {number} [durationMs] Defaults to the time since the first token of what the server is saying.
   */
  interrupt(heardText, durationMs) {
    this.#connected();
    // The caller interrupts what is being said. While nothing is, it is the reply still to come.
    const interrupted = this.#talk ? this.#talk.reply : this.#reply;
    if (interrupted) interrupted.interrupted = true;
    const playingSince = this.#talk?.firstTokenAt ?? null;
    this.#send({
      type: "interrupt",
      utteranceUntilInterrupt: heardText,
      durationUntilInterruptMs: durationMs ?? (playingSince === null ? 0 : Math.round(performance.now() - playingSince)),
    });
  }

  /**
   * The caller presses a key. Twilio reports keys only when the TwiML or a
   * `config` message turns on `dtmfDetection`; without it nothing is sent.
   *
   * @param {string} digit One of 0-9, * and #.
   * @returns {boolean} Whether the server was told.
   */
  dtmf(digit) {
    if (!/^[0-9*#]$/.test(digit)) throw new Error(`Not a DTMF digit: ${JSON.stringify(digit)}`);
    this.#connected();
    if (!this.#dtmfDetection) return false;
    this.#send({ type: "dtmf", digit });
    return true;
  }

  /** The caller hangs up: the socket closes without any message. */
  async hangup() {
    if (!this.#socket) {
      // Never connected: there is no socket whose close would end the call.
      this.ended ??= { by: "caller" };
      this.#markClosed();
      return;
    }
    this.ended ??= { by: "caller" };
    const socket = this.#socket;
    socket.close();
    // A server that never answers the close would keep the socket half-open for a long time.
    const force = setTimeout(() => socket.terminate(), 1000);
    await this.closed;
    clearTimeout(force);
  }

  /**
   * @param {string} url
   * @param {Record<string, string>} headers
   * @param {number} timeoutMs
   */
  async #connect(url, headers, timeoutMs) {
    const socket = new WebSocket(url, { headers, handshakeTimeout: timeoutMs });
    this.#socket = socket;
    socket.on("message", (data) => this.#onMessage(data.toString()));
    socket.on("close", () => {
      this.ended ??= { by: "connection" };
      const error = new Error("The call ended before the reply was complete");
      this.#reply?.reject(error);
      this.#reply = null;
      for (const waiter of this.#unpromptedWaiters.splice(0)) waiter.reject(new Error("The call has ended"));
      this.#markClosed();
    });
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", (error) => reject(new Error(`WebSocket ${url} failed: ${error.message}`, { cause: error })));
    });
    // Without a listener, a later socket error would crash the process.
    socket.on("error", () => {});
  }

  /** @param {string} raw */
  #onMessage(raw) {
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.#rejectMessage("not JSON", undefined);
      return;
    }
    this.received.push(parsed);
    const problem = messageProblem(parsed);
    if (problem) {
      this.#rejectMessage(problem, /** @type {{ type?: unknown } | null} */ (parsed)?.type);
      return;
    }
    const message = /** @type {Record<string, any>} */ (parsed);

    if (message.type === "end") {
      // The first `end` counts; a later one changes nothing.
      this.ended ??= { by: "server", ...(message.handoffData !== undefined && { handoffData: message.handoffData }) };
      if (this.#options.closeDelayMs > 0) setTimeout(() => this.#socket?.close(), this.#options.closeDelayMs);
      else this.#socket?.close();
    } else if (message.type === "text") {
      this.#onText(message);
    } else if (message.type === "language") {
      this.#switchLanguage(message);
    } else if (message.type === "config") {
      if (typeof message.session?.dtmfDetection === "boolean") this.#dtmfDetection = message.session.dtmfDetection;
      this.#switchLanguage(message.session ?? {});
      for (const language of [message.language ?? []].flat()) {
        if (typeof language?.code === "string" && language.code !== "current") this.#ttsLanguages.add(language.code);
      }
    }
  }

  /** @param {{ ttsLanguage?: unknown, transcriptionLanguage?: unknown }} settings Of a `language` or `config` message. */
  #switchLanguage({ ttsLanguage, transcriptionLanguage }) {
    if (typeof ttsLanguage === "string") this.#ttsLanguages.add(ttsLanguage);
    if (typeof transcriptionLanguage === "string") {
      this.#language = transcriptionLanguage === "multi" ? this.#options.spokenLanguage : transcriptionLanguage;
    }
  }

  /**
   * Twilio answers a message it cannot process with an `error` message and carries on.
   *
   * @param {string} problem
   * @param {unknown} type
   */
  #rejectMessage(problem, type) {
    this.protocolErrors.push(problem);
    this.#send({ type: "error", description: errorDescription(problem, type) });
  }

  /** @param {Record<string, any>} message A valid `text` message. */
  #onText(message) {
    // A talk cycle that starts while a prompt waits for its answer is that answer.
    // One that was already running when the prompt was sent is not.
    const talk = (this.#talk ??= { text: "", lang: undefined, firstTokenAt: null, reply: this.#reply });
    if (message.token !== "") {
      // The documentation says "the first token". An empty token cannot be spoken, so the first one with text counts here.
      if (talk.firstTokenAt === null) {
        talk.firstTokenAt = performance.now();
        talk.lang = message.lang;
        if (talk.lang !== undefined && !this.#ttsLanguages.has(talk.lang)) {
          this.warnings.push(
            `A reply asks for lang "${talk.lang}", which the TwiML has no <Language> element for. ` +
              `Twilio documents error 64106 for a language without TTS settings and does not speak such a reply.`,
          );
        }
      }
      talk.text += message.token;
      talk.reply?.onToken?.(message.token, talk.text);
    }
    if (message.last !== true) return;

    this.#talk = null;
    const { text, lang, firstTokenAt, reply } = talk;
    if (!reply) {
      this.#deliverUnprompted({ text, lang });
      return;
    }
    // A cycle without any text is the server ending something it had not started to say, for example
    // a reply nobody waited for any longer. It answers the prompt only if the caller cut that answer off.
    if (text === "" && !reply.interrupted) return;
    if (this.#reply === reply) this.#reply = null;
    reply.resolve({
      text,
      lang,
      timeToFirstTokenMs: firstTokenAt === null ? null : Math.round(firstTokenAt - reply.startedAt),
      interrupted: reply.interrupted,
    });
  }

  /** @param {Utterance} utterance */
  #deliverUnprompted(utterance) {
    if (utterance.text === "") return;
    this.unprompted.push(utterance);
    const waiter = this.#unpromptedWaiters.shift();
    if (waiter) {
      this.#unpromptedTaken++;
      waiter.resolve(utterance);
    }
  }

  #connected() {
    if (!this.#socket || this.#socket.readyState !== WebSocket.OPEN) throw new Error("The call is not connected");
  }

  /** @param {Record<string, unknown>} message */
  #send(message) {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }
}

/**
 * The TwiML names the public `wss://` address. A local run connects to the
 * server at `baseUrl` instead: same path, plain `ws://` when the base is plain http.
 *
 * @param {string} twimlUrl
 * @param {string} baseUrl
 */
export function connectableUrl(twimlUrl, baseUrl) {
  const base = new URL(baseUrl);
  if (base.protocol !== "http:") return twimlUrl;
  const url = new URL(twimlUrl);
  url.protocol = "ws:";
  url.host = base.host;
  return url.href;
}
