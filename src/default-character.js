// @ts-check
import { supervisorCharacter } from "./characters/index.js";

/**
 * The character a phone call talks to. Until the call session switches between
 * supervisor and customer (src/call/session.js), a call stays with the supervisor,
 * whose greeting is the TwiML welcome greeting.
 */
export function defaultCharacter() {
  return supervisorCharacter();
}
