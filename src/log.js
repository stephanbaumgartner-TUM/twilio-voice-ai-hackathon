// @ts-check

/**
 * Describes an error for the logs without its message or stack. Those can quote
 * the request, and with it what the caller or the agent said.
 *
 * @param {unknown} error
 */
export function errorSummary(error) {
  if (!(error instanceof Error)) return "non-error value thrown";
  const { status, code, provider } = /** @type {{ status?: unknown, code?: unknown, provider?: unknown }} */ (error);
  return [
    error.name,
    typeof status === "number" ? `status ${status}` : "",
    typeof code === "string" ? `code ${code}` : "",
    typeof provider === "string" ? `provider ${provider}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The last six characters of a call SID: enough to tell calls apart in the logs.
 *
 * @param {unknown} callSid
 */
export function shortSid(callSid) {
  return typeof callSid === "string" ? callSid.slice(-6) : "unknown";
}
