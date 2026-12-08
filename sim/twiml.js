// @ts-check

/**
 * What the simulator needs from the TwiML a webhook returned.
 *
 * @typedef {object} ParsedTwiml
 * @property {{
 *   url: string,
 *   welcomeGreeting: string,
 *   attributes: Record<string, string>,
 *   languages: Record<string, string>[],
 *   parameters: Record<string, string>,
 * } | null} relay The <ConversationRelay> noun, or `null` when the TwiML does something else.
 *   Each language has `code` and, if given, `voice`, `ttsProvider` and the other <Language> attributes.
 *   `parameters` holds the <Parameter> children, which Twilio hands back as `customParameters` in `setup`.
 * @property {string[]} verbs Names of the elements the TwiML uses, for example `Reject` or `Say`.
 * @property {string} spoken Text of <Say> elements.
 */

/**
 * Reads the few things the simulator cares about with regular expressions. This
 * is no XML parser: it handles the documented <ConversationRelay>, <Language>
 * and <Parameter> elements and the verbs a webhook might answer with instead.
 *
 * @param {string} xml
 * @returns {ParsedTwiml}
 */
export function parseTwiml(xml) {
  const verbs = [...xml.matchAll(/<(Connect|Reject|Say|Hangup|Play|Pause|Dial|Redirect|Gather|Record)\b/g)].map(
    (match) => /** @type {string} */ (match[1]),
  );
  const spoken = [...xml.matchAll(/<Say\b[^>]*>([\s\S]*?)<\/Say>/g)]
    .map((match) => unescapeXml(match[1] ?? ""))
    .join(" ");

  const element = /<ConversationRelay\b([^>]*?)\/?>/.exec(xml);
  if (!element) return { relay: null, verbs, spoken };
  const attributes = parseAttributes(element[1] ?? "");
  const languages = [...xml.matchAll(/<Language\b([^>]*?)\/?>/g)].map((match) => {
    const language = parseAttributes(match[1] ?? "");
    return { code: "", ...language };
  });
  /** @type {Record<string, string>} */
  const parameters = {};
  for (const match of xml.matchAll(/<Parameter\b([^>]*?)\/?>/g)) {
    const { name, value } = parseAttributes(match[1] ?? "");
    if (name) parameters[name] = value ?? "";
  }
  return {
    relay: {
      url: attributes.url ?? "",
      welcomeGreeting: attributes.welcomeGreeting ?? "",
      attributes,
      languages,
      parameters,
    },
    verbs,
    spoken,
  };
}

/** @param {string} source */
function parseAttributes(source) {
  /** @type {Record<string, string>} */
  const attributes = {};
  for (const match of source.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attributes[/** @type {string} */ (match[1])] = unescapeXml(match[2] ?? match[3] ?? "");
  }
  return attributes;
}

/** @param {string} value */
function unescapeXml(value) {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}
