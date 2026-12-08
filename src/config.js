// @ts-check
// The settings the service runs with, read from the environment once. The parsing is in `settings.js`.
// Entry points load `.env` (`import "dotenv/config"`) before they import this module; tests do not.
import { loadConfig } from "./settings.js";

export { DEFAULT_BASE_URL, DEFAULT_MODEL, loadConfig } from "./settings.js";

export const config = loadConfig(process.env);
