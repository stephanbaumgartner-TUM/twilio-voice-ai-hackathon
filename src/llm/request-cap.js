// @ts-check

/**
 * Wraps a model client for ONE call and counts every request it starts, for both characters and also for
 * requests that are aborted a moment later (a caller who talks over every reply starts a new request each
 * time, and a reply aborted before its first token is no turn). At `max` requests the next one is not sent:
 * `onLimit` runs once and the request fails as if it had been aborted, so nothing is spoken, nothing is
 * stored in a history and no provider is contacted.
 *
 * @param {import("./types.js").ModelClient} client
 * @param {object} options
 * @param {number} options.max Requests allowed per call. 0 or less: no cap.
 * @param {() => void} options.onLimit Called once, after the request that hit the cap was refused. It must end the call.
 * @returns {import("./types.js").ModelClient & { readonly count: number }}
 */
export function capModelRequests(client, { max, onLimit }) {
  let count = 0;
  let limited = false;
  return {
    get count() {
      return count;
    },
    messages: {
      stream(params) {
        if (max <= 0 || count < max) {
          count += 1;
          return client.messages.stream(params);
        }
        return refusedStream(() => {
          if (limited) return;
          limited = true;
          onLimit();
        });
      },
    },
  };
}

/**
 * A stream that never produces text and fails like an aborted request. `onRefused` runs on a later
 * microtask, so the caller has stored the stream before the call is closed and can still abort it.
 *
 * @param {() => void} onRefused
 * @returns {import("./types.js").ModelStream}
 */
function refusedStream(onRefused) {
  const aborted = Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
  const finished = new Promise((_, reject) => {
    queueMicrotask(() => {
      try {
        onRefused();
      } finally {
        reject(aborted);
      }
    });
  });
  finished.catch(() => {});
  return {
    on() {
      return this;
    },
    abort() {},
    finalMessage: () => /** @type {Promise<never>} */ (finished),
  };
}
