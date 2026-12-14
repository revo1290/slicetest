import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import type { Runtime, RuntimeExtension, ScenarioContext } from "../runner/runtime.js";
import type { ContextExtension } from "../runner/scenario.js";

type Playwright = typeof import("playwright");

/** The scenario context of `slicetest/browser`: everything a scenario has, and a page. */
export type BrowserScenarioContext = ScenarioContext & {
  /**
   * A Playwright page in a browser context of its own, so cookies and storage don't reach the next
   * scenario. `page.goto("/")` opens `browser.url` (the app, or a frontend among `services`).
   */
  page: Page;
};

const KEY = Symbol.for("slicetest.browser");
/** Lines kept per list, so a page that polls doesn't bury the rest of the failure output. */
const MAX_LINES = 30;
/** What the page loaded that says something about the app; scripts, styles and images only when they failed. */
const LISTED = new Set(["document", "fetch", "xhr", "eventsource", "websocket"]);

/** Playwright, an optional peer dependency, loaded by the first scenario that asks for a page. */
export async function loadPlaywright(load: () => Promise<unknown> = () => import("playwright")): Promise<Playwright> {
  try {
    const mod = (await load()) as Playwright & { default?: Playwright };
    return mod.default ?? mod;
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_MODULE_NOT_FOUND" || (e as { code?: string }).code === "MODULE_NOT_FOUND") {
      throw new Error("slicetest: page needs Playwright, an optional peer dependency: npm i -D playwright, then npx playwright install chromium");
    }
    throw e;
  }
}

interface Notes {
  url?: string;
  screenshot?: string;
  requests: string[];
  console: string[];
}

/** One browser per runtime (per test file, or per worker with `app.scope: worker`), and a context per scenario. */
class BrowserSession implements RuntimeExtension {
  #browser?: Promise<Browser>;
  #notes?: Notes;

  constructor(private readonly runtime: Runtime) {}

  #launch() {
    const { name, headless } = this.runtime.options.browser;
    this.#browser ??= loadPlaywright().then(async (pw) => {
      try {
        const browser = await pw[name].launch({ headless });
        browser.once("disconnected", () => { this.#browser = undefined; });
        return browser;
      } catch (e) {
        throw new Error(`slicetest: couldn't start ${name} for page (browser.name): ${(e as Error).message}`, { cause: e });
      }
    });
    // A launch that failed is tried again by the next scenario, which then fails with the same reason.
    this.#browser.catch(() => (this.#browser = undefined));
    return this.#browser;
  }

  async open(scenario: { file: string; name: string; id: string; timeout: number }) {
    const browser = await this.#launch();
    const baseURL = this.runtime.placeholders(this.runtime.options.browser.url, "browser.url");
    const context = await browser.newContext({ baseURL });
    // Below the scenario's own timeout, so Playwright's error, which names the locator, comes first.
    if (scenario.timeout > 0) context.setDefaultTimeout(Math.max(1000, scenario.timeout - 1000));
    const notes: Notes = { requests: [], console: [] };
    this.#notes = notes;
    this.#watch(context, notes);
    const page = await context.newPage().catch(async (error) => {
      await context.close().catch(() => {});
      throw error;
    });
    return { page, close: (error?: unknown) => this.#close(context, page, notes, scenario, error) };
  }

  #watch(context: BrowserContext, notes: Notes) {
    const push = (list: string[], line: string) => {
      list.push(line);
      if (list.length > MAX_LINES) list.splice(0, list.length - MAX_LINES, "…");
    };
    context.on("response", (res) => {
      const req = res.request();
      if (LISTED.has(req.resourceType()) || res.status() >= 400) push(notes.requests, `${req.method()} ${res.url()} → ${res.status()}`);
    });
    context.on("requestfailed", (req) => push(notes.requests, `${req.method()} ${req.url()} → failed: ${req.failure()?.errorText ?? "no answer"}`));
    context.on("console", (msg) => {
      if (msg.type() === "error") push(notes.console, `console error: ${msg.text()}`);
    });
    context.on("weberror", (err) => push(notes.console, `uncaught in the page: ${err.error().message}`));
  }

  async #close(context: BrowserContext, page: Page, notes: Notes, scenario: { file: string; name: string; id: string }, error?: unknown) {
    try {
      notes.url = page.isClosed() ? undefined : page.url();
      const dir = this.runtime.options.browser.screenshots;
      if (error !== undefined && dir && !page.isClosed()) {
        // Different titles (including non-Latin ones) can have the same slug, even in one file.
        const suffix = createHash("sha256").update(scenario.file).update("\0").update(scenario.id).digest("hex").slice(0, 12);
        const file = path.join(dir, `${path.basename(scenario.file)}--${slug(scenario.name)}--${suffix}.png`);
        try {
          await mkdir(dir, { recursive: true });
          await page.screenshot({ path: file, fullPage: true, timeout: 5000 });
          notes.screenshot = file;
        } catch {
          // A bad directory or a page that crashed must not replace the scenario's own failure.
        }
      }
    } finally {
      await context.close().catch(() => {});
    }
  }

  beforeScenario() {
    this.#notes = undefined;
  }

  diagnostics() {
    const notes = this.#notes;
    if (!notes) return undefined;
    const lines = [`  page: ${notes.url ?? "(closed)"}`];
    if (notes.screenshot) lines.push(`  screenshot: ${notes.screenshot}`);
    if (notes.requests.length) lines.push("  requests from the page:", ...notes.requests.map((r) => `    ${r}`));
    else lines.push("  requests from the page: (none)");
    lines.push(...notes.console.map((c) => `  ${c}`));
    return `browser:\n${lines.join("\n")}`;
  }

  async stop() {
    const browser = await this.#browser?.catch(() => undefined);
    await browser?.close();
  }
}

function slug(name: string) {
  return name.replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100) || "scenario";
}

/** Adds `page` to the scenario context. */
export const browserExtension: ContextExtension<BrowserScenarioContext> = {
  async open(runtime, scenario) {
    const session = runtime.extension(KEY, () => new BrowserSession(runtime));
    const { page, close } = await session.open(scenario);
    // Not a spread: it would call the context's getters (`mail`, `auth`, `grpc`), which throw when they're off.
    const context = Object.defineProperty(runtime.context(), "page", { value: page, enumerable: true }) as BrowserScenarioContext;
    return { context, close };
  },
};
