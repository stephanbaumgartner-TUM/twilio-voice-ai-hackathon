// @ts-check
import { createHmac } from "node:crypto";

/**
 * A Twilio Access Token with a Voice grant, for the Voice JavaScript SDK in the browser.
 *
 * The format follows Twilio's helper library (`twilio/lib/jwt/AccessToken.js`): a JWT signed with HS256 and the API
 * key secret, header `cty: twilio-fpa;v=1`, issuer the API key SID, subject the account SID, and
 * `grants.voice.outgoing.application_sid` naming the TwiML App whose voice URL is our `/twiml`.
 * Written here instead of pulling in the whole helper library for one function.
 *
 * The grant allows outgoing calls only, and only to that TwiML App: a token cannot be used to call a phone number,
 * because the App's voice URL decides what happens and it always answers with ConversationRelay.
 *
 * @param {object} options
 * @param {string} options.accountSid
 * @param {string} options.apiKey API key SID (SK...).
 * @param {string} options.apiSecret
 * @param {string} options.appSid TwiML App SID (AP...).
 * @param {string} options.identity Becomes `From: client:<identity>` on `/twiml`.
 * @param {number} options.ttlSeconds
 * @param {number} [options.nowMs]
 */
export function createVoiceToken({ accountSid, apiKey, apiSecret, appSid, identity, ttlSeconds, nowMs = Date.now() }) {
  const now = Math.floor(nowMs / 1000);
  const header = { alg: "HS256", typ: "JWT", cty: "twilio-fpa;v=1" };
  const payload = {
    jti: `${apiKey}-${now}`,
    iss: apiKey,
    sub: accountSid,
    iat: now,
    exp: now + ttlSeconds,
    grants: { identity, voice: { outgoing: { application_sid: appSid } } },
  };
  const body = `${encode(header)}.${encode(payload)}`;
  const signature = createHmac("sha256", apiSecret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

/** @param {object} value */
function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
