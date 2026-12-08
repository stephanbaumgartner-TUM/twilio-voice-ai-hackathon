// @ts-check
// Optional timer that keeps a free instance awake. Railway puts a free service to sleep after five to
// ten minutes without outbound traffic, and an answered request counts as outbound traffic
// (https://docs.railway.com/deployments/serverless). So the service asks itself for `/health` through
// its public address now and then. Off by default: staying awake uses the host's free monthly allowance.

const HEALTH_TIMEOUT_MS = 10_000;
const LOG_EVERY_MS = 60 * 60 * 1000;

/**
 * Starts the timer. With `seconds` 0, or without a public host, nothing runs and `stop()` does nothing.
 * A failed request never throws and never stops the timer; failures are logged at most once an hour.
 * The answer is thrown away, and so is its body.
 *
 * @param {object} options
 * @param {number} options.seconds Interval; 0 is off.
 * @param {string} options.host Public hostname without scheme and path; empty when unknown.
 * @param {typeof fetch} [options.fetch]
 * @param {(callback: () => void, ms: number) => unknown} [options.setInterval]
 * @param {(handle: unknown) => void} [options.clearInterval]
 * @param {() => number} [options.now]
 * @param {(event: string, fields?: Record<string, string | number | boolean | null>, level?: "info" | "warn") => void} options.log
 * @returns {{ stop(): void }}
 */
export function startKeepAwake({
  seconds,
  host,
  fetch: fetchFn = fetch,
  setInterval: setIntervalFn = (callback, ms) => setInterval(callback, ms),
  clearInterval: clearIntervalFn = (handle) => clearInterval(/** @type {NodeJS.Timeout} */ (handle)),
  now = Date.now,
  log,
}) {
  if (!(seconds > 0)) return { stop() {} };
  if (!host) {
    log("config_warning", { reason: "KEEP_AWAKE_SECONDS is set, but the public host is not known (set PUBLIC_HOST): keep-awake is off" }, "warn");
    return { stop() {} };
  }
  const url = `https://${host}/health`;
  let stopped = false;
  let failures = 0;
  /** @type {number | null} */
  let lastLogged = null;

  /** @param {unknown} reason */
  function fail(reason) {
    failures += 1;
    const time = now();
    if (lastLogged !== null && time - lastLogged < LOG_EVERY_MS) return;
    lastLogged = time;
    log("keep_awake_failed", { where: "keep_awake", error: describe(reason), failures }, "warn");
    failures = 0;
  }

  async function ping() {
    try {
      const response = await fetchFn(url, { redirect: "manual", signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      await response.body?.cancel().catch(() => {});
      if (response.status !== 200) fail(`status ${response.status}`);
    } catch (error) {
      fail(error);
    }
  }

  const handle = setIntervalFn(() => {
    if (!stopped) void ping();
  }, seconds * 1000);
  /** @type {{ unref?: () => unknown }} */ (handle)?.unref?.();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearIntervalFn(handle);
    },
  };
}

/**
 * Error name and code only: never the message, which can quote the address.
 *
 * @param {unknown} reason
 */
function describe(reason) {
  if (typeof reason === "string") return reason;
  if (!(reason instanceof Error)) return "non-error value thrown";
  const code = /** @type {{ code?: unknown }} */ (reason.cause ?? reason).code;
  return typeof code === "string" ? `${reason.name}, code ${code}` : reason.name;
}
