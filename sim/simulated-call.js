// @ts-check
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { twilioSignature } from "./signature.js";
import { parseTwiml } from "./twiml.js";

/**
 * The complete answer to one `say()`.
 *
 * @typedef {object} Reply
 * @property {string} text All tokens, concatenated.
 * @property {string | undefined} lang `lang` of the first token that had one.
 * @property {number | null} timeToFirstTokenMs From sending the prompt to the first token with text; `null` if there was none.
 * @property {boolean} interrupted Whether `interrupt()` was called while the reply was running.
 */

/**
 * @typedef {object} CallEnd
 * @property {"caller" | "server" | "connection" | "twiml"} by `caller`: hang-up. `server`: an `end` message.
 *   `connection`: the socket closed without one. `twiml`: the TwiML never connected a WebSocket.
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
 * Plays the Twilio side of a ConversationRelay call against a running server:
 * the `/twiml` webhook, then the WebSocket with its `setup`, `prompt`,
 * `interrupt` and `dtmf` messages. There is no audio, the caller "speaks" text.
 * Protocol: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 */
export class SimulatedCall {
  /** Every message the server sent over the WebSocket, in order. @type {any[]} */
  received = [];
  /** `null` while the call is going on. @type {CallEnd | null} */
  ended = null;
  /** Resolves when the WebSocket is closed (or never opened because the TwiML did not connect one). @type {Promise<void>} */
  closed;

  #options;
  /** @type {WebSocket | null} */
  #socket = null;
  /** Language the simulated speech recognition reports in `prompt` messages. */
  #language = "en-US";
  /** @type {() => void} */
  #markClosed = () => {};
  /**
   * @type {{
   *   startedAt: number, text: string, lang: string | undefined, firstTokenAt: number | null, interrupted: boolean,
   *   onToken?: (token: string, textSoFar: string) => void,
   *   resolve: (reply: Reply) => void, reject: (error: Error) => void,
   * } | null}
   */
  #reply = null;

  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl] Where the server listens.
   * @param {string} [options.from] Caller number. Fictional by default.
   * @param {string} [options.to] Dialed number. Fictional by default.
   * @param {string} [options.callSid]
   * @param {string} [options.authToken] When given, requests carry an `X-Twilio-Signature` made with it.
   * @param {string} [options.wsSignatureUrl] The URL the WebSocket handshake is signed for.
   *   Twilio does not document which form it signs, so this is configurable. Default: the `wss://` URL from the TwiML.
   */
  constructor(options = {}) {
    this.#options = {
      baseUrl: options.baseUrl ?? "http://127.0.0.1:8080",
      from: options.from ?? "+15555550100",
      to: options.to ?? "+15555550101",
      callSid: options.callSid ?? `CA${randomBytes(16).toString("hex")}`,
      authToken: options.authToken,
      wsSignatureUrl: options.wsSignatureUrl,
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
    const { baseUrl, from, to, callSid, authToken, wsSignatureUrl } = this.#options;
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
    if (authToken) headers["x-twilio-signature"] = twilioSignature(authToken, webhookUrl, form);

    const response = await fetch(webhookUrl, { method: "POST", headers, body: new URLSearchParams(form) });
    const twiml = await response.text();
    if (!response.ok) throw new Error(`POST /twiml answered ${response.status}`);

    const parsed = parseTwiml(twiml);
    if (!parsed.relay) {
      this.ended = { by: "twiml" };
      this.#markClosed();
      return { relay: false, twiml, verbs: parsed.verbs, spoken: parsed.spoken };
    }

    const { url, welcomeGreeting, attributes, languages } = parsed.relay;
    this.#language = attributes.language || attributes.transcriptionLanguage || languages[0]?.code || "en-US";
    /** @type {Record<string, string>} */
    const handshakeHeaders = {};
    if (authToken) handshakeHeaders["x-twilio-signature"] = twilioSignature(authToken, wsSignatureUrl ?? url);
    await this.#connect(connectableUrl(url, baseUrl), handshakeHeaders);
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
      customParameters: {},
    });
    return { relay: true, twiml, verbs: parsed.verbs, spoken: parsed.spoken, url, welcomeGreeting, languages };
  }

  /**
   * The caller says something. Resolves when the server's reply is complete,
   * which is a `text` message with `last: true`.
   *
   * @param {string} text
   * @param {object} [options]
   * @param {(token: string, textSoFar: string) => void} [options.onToken] Called for every token as it arrives.
   * @param {number} [options.timeoutMs] Give up on a reply that does not finish. Default 60 seconds.
   * @returns {Promise<Reply>}
   */
  say(text, { onToken, timeoutMs = 60_000 } = {}) {
    if (this.#reply) return Promise.reject(new Error("The previous reply is not complete yet"));
    return new Promise((resolve, reject) => {
      this.#connected();
      const timer = setTimeout(() => {
        this.#reply = null;
        reject(new Error(`No complete reply within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#reply = {
        startedAt: performance.now(),
        text: "",
        lang: undefined,
        firstTokenAt: null,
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
      this.#send({ type: "prompt", voicePrompt: text, lang: this.#language, last: true });
    });
  }

  /**
   * The caller talks over the reply. A running `say()` still resolves when the
   * server ends the reply, with `interrupted: true`.
   *
   * @param {string} heardText The part of the reply that was played before the caller cut in.
   * @param {number} [durationMs] Defaults to the time since the prompt was sent.
   */
  interrupt(heardText, durationMs) {
    this.#connected();
    const running = this.#reply;
    if (running) running.interrupted = true;
    this.#send({
      type: "interrupt",
      utteranceUntilInterrupt: heardText,
      durationUntilInterruptMs: durationMs ?? (running ? Math.round(performance.now() - running.startedAt) : 0),
    });
  }

  /** @param {string} digit One of 0-9, * and #. */
  dtmf(digit) {
    if (!/^[0-9*#]$/.test(digit)) throw new Error(`Not a DTMF digit: ${JSON.stringify(digit)}`);
    this.#connected();
    this.#send({ type: "dtmf", digit });
  }

  /** The caller hangs up: the socket closes without any message. */
  async hangup() {
    if (this.#socket && !this.ended) {
      this.ended = { by: "caller" };
      this.#socket.close();
    }
    await this.closed;
  }

  /**
   * @param {string} url
   * @param {Record<string, string>} headers
   */
  async #connect(url, headers) {
    const socket = new WebSocket(url, { headers });
    this.#socket = socket;
    socket.on("message", (data) => this.#onMessage(data.toString()));
    socket.on("close", () => {
      this.ended ??= { by: "connection" };
      this.#reply?.reject(new Error("The call ended before the reply was complete"));
      this.#reply = null;
      this.#markClosed();
    });
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    // Without a listener, a later socket error would crash the process.
    socket.on("error", () => {});
  }

  /** @param {string} raw */
  #onMessage(raw) {
    /** @type {any} */
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    this.received.push(message);
    if (message?.type === "end") {
      this.ended = { by: "server", ...(typeof message.handoffData === "string" && { handoffData: message.handoffData }) };
      this.#socket?.close();
      return;
    }
    const reply = this.#reply;
    if (message?.type !== "text" || !reply) return;
    if (typeof message.token === "string" && message.token !== "") {
      reply.firstTokenAt ??= performance.now();
      reply.lang ??= message.lang;
      reply.text += message.token;
      reply.onToken?.(message.token, reply.text);
    }
    if (message.last === true) {
      this.#reply = null;
      reply.resolve({
        text: reply.text,
        lang: reply.lang,
        timeToFirstTokenMs: reply.firstTokenAt === null ? null : Math.round(reply.firstTokenAt - reply.startedAt),
        interrupted: reply.interrupted,
      });
    }
  }

  #connected() {
    if (!this.#socket || this.#socket.readyState !== WebSocket.OPEN) throw new Error("The call is not connected");
  }

  /** @param {Record<string, unknown>} message */
  #send(message) {
    this.#socket?.send(JSON.stringify(message));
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
