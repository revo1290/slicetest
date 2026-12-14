import { browserExtension, type BrowserScenarioContext } from "./browser/browser.js";
import { scenarios } from "./runner/scenario.js";

// Re-exported for the matcher types it brings along: `import type {}` is dropped from the declarations.
export type { OrderedCall } from "./assertions/matchers.js";
export type { BrowserScenarioContext } from "./browser/browser.js";
export type { BrowserOptions } from "./config/config.js";
export type { ScenarioOptions } from "./runner/scenario.js";

/**
 * A scenario with a browser: `page` (Playwright) next to `http`, `db` and `stub`. The database, stubs and
 * the browser's cookies and storage are reset before each scenario; a failure prints the page's address,
 * its requests and console errors, and saves a screenshot. Needs `npm i -D playwright`.
 */
export const scenario = scenarios<BrowserScenarioContext>(browserExtension);
