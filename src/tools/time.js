// @ts-check

/** Example tool. Copy this file to add a new one, then register it in ./index.js. */

/** @type {import("./index.js").VoiceTool} */
export const getCurrentTime = {
  definition: {
    name: "get_current_time",
    description:
      "Get the current date and time in a given time zone. Use this whenever the caller asks what time or what date it is.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        timezone: {
          type: "string",
          description: "IANA time zone name, for example Europe/Berlin or America/New_York",
        },
      },
      required: ["timezone"],
      additionalProperties: false,
    },
  },
  run(input) {
    const { timezone } = /** @type {{ timezone: string }} */ (input);
    // Throws a RangeError for an unknown zone; runTool reports that back to the model.
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "short",
    }).format(new Date());
  },
};
