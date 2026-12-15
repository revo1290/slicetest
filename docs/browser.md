# Browser scenarios: `slicetest/browser`

[Documentation](README.md) · [README](../README.md)

End-to-end tests through a browser are the closest check to what users do, and the most expensive to keep running: each needs a backend, a database with known rows, the third-party services the app calls, and a way to start every test from the same state. slicetest already provides those for its HTTP scenarios. `slicetest/browser` adds a [Playwright](https://playwright.dev/docs/api/class-page) `page` to the same scenario, so a browser test gets the same per-worker database, reset, stubs and failure output.

```ts
import { expect } from "vitest";
import { scenario } from "slicetest/browser";

scenario("a poll created in the page is stored and announced", async ({ page, db, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");

  await page.goto("/");
  await page.getByLabel("Title").fill("Dogs or cats?");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByRole("listitem").filter({ hasText: "Dogs or cats?" }).waitFor();

  await expect(db).toHaveRow("polls", { title: "Dogs or cats?" });
  expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "New poll: Dogs or cats?" } });
});
```

Browser scenarios are TypeScript (or JavaScript) files. `npx slicetest` runs `*.scenario.yaml` only, unless the config says otherwise, so with a `slicetest.config.yaml` (what `init` writes) add them to `include`; it names the files it leaves out. With the [Vitest plugin](../README.md#configure), use Vitest's `test.include`.

```yaml
# slicetest.config.yaml
include: ["**/*.scenario.{yaml,yml}", "scenarios/**/*.test.ts"]
```

The context has everything `scenario` from `slicetest` has (`http`, `db`, `stub`, `mail`, `auth`, …) and `page`. The two kinds of scenario can sit in one project and one file.

Playwright is an optional peer dependency:

```sh
npm i -D playwright
npx playwright install chromium    # add --with-deps on a Linux machine without a browser's libraries
```

With `browser` in the config, `npx slicetest doctor` checks that both are there.

## Which tests to write with a page

A browser scenario costs more than an HTTP one: the browser starts once per test file, a page renders, and Playwright waits for what it asked for. In [`examples/browser-vs-api`](../examples/browser-vs-api/README.md) the same check took a median of 27 ms as an HTTP scenario and 162 ms with a page, and the first browser scenario of a file 0.6 s, mostly starting Chromium (one machine, a page with one form). A suite that stays fast keeps most checks at the HTTP level (status, rows, outbound calls, error cases, permissions) and uses pages for the flows that only a browser shows: the main paths through the screens, forms that JavaScript submits, what the page shows after an error. Logic with many branches belongs in unit tests of the app's own language, where its dependencies can be replaced.

## Where the page goes: `browser.url`

`page.goto("/")` opens `browser.url`, which is the app itself by default (`{{app.url}}`): right for an app that serves its own pages (Next.js, Rails, Django, Laravel, a server-rendered Node app).

When the frontend is a separate process (a Vite or Next.js dev server in front of an API), start it as one of `services` and point the browser at it. A service whose `command` or `env` names `{{app.url}}` or `{{app.port}}` is started after the app, so it can forward API calls there:

```yaml
app:
  command: node api.js                       # the API, which `http` scenarios call too
services:
  web:
    command: npx vite --port {{service.web.port}} --strictPort
    env: { API_URL: "{{app.url}}" }          # the dev server's proxy target for /api
    ready: { path: / }
browser:
  url: "{{service.web}}"
```

While such a service exists, the app keeps its port when it restarts (`restart: scenario`, a crash, `idle` timing out), so the URL the frontend was given stays valid. A frontend's `ready` path should answer without the API, or use `ready: { log }`.

## What each scenario starts from

| | Before each scenario |
|---|---|
| Database rows, stubs, mail, the `http` client | Reset, as for every scenario ([state between scenarios](state-isolation.md)) |
| The browser context: cookies, `localStorage`, `sessionStorage`, IndexedDB, cache, permissions | New: every scenario gets a browser context of its own, closed when the scenario ends |
| The browser process | Kept: one per test file (per worker with `app.scope: worker`), started by the first scenario that asks for a page |
| The frontend process | Kept, like any service (`restart`, `reset` and `idle` apply to it) |

If the browser disconnects, the next browser scenario launches a new one. Pages from different scenarios share nothing but the browser process, so a scenario logged in by an earlier one doesn't stay logged in.

## When it fails

A failed browser scenario prints a `browser:` section with the rest of the [failure output](configuration.md#when-a-scenario-fails):

```
--- slicetest ---
browser:
  page: http://127.0.0.1:33249/
  screenshot: node_modules/.cache/slicetest/screenshots/polls.scenario.ts--a-poll-created-in-the-page--37f5a6b93402.png
  requests from the page:
    GET http://127.0.0.1:33249/ → 200
    GET http://127.0.0.1:33249/api/polls → 200
    POST http://127.0.0.1:33249/api/polls → 502
  console error: creating the poll failed with 502

stub calls during this scenario:
  slack: POST /hook → 500  {"text":"New poll: Tea?"}

database changes during this scenario: (none)
…
```

- **page**: where the page was when the scenario failed.
- **screenshot**: the whole page at that moment, taken when the scenario's body threw. `browser.screenshots` sets the directory, or `false` for none. A short suffix distinguishes scenarios whose names produce the same filename. If saving fails, the original error is still reported.
- **requests from the page**: documents, `fetch` / XHR, server-sent events and WebSockets, with their status; scripts, styles and images only when they answered 400 or more or failed. The last 30 are kept.
- **console errors** and errors the page didn't catch.

The page's requests are listed in the failure output even when the body passed and an after-scenario check failed (a stub call no route matched, an OpenAPI mismatch).

## Timeouts

A scenario's timeout covers the browser too (Vitest's `testTimeout`, 5 s by default, or `timeout` in the config). Set it with room for the pages: `timeout: 15000`, or `scenario(name, body, { timeout: 15000 })`. Playwright's own timeout for each action is set one second below what is left of the scenario's, so a locator that never matches fails with Playwright's message, which names the locator, instead of Vitest's.

Playwright's `expect(locator)` assertions come with `@playwright/test`, which is not used here. Wait for what the page shows with `locator.waitFor()`, or poll: `await expect.poll(() => page.getByRole("listitem").count()).toBe(1)`.

## Configuration

| Option | Default | |
|---|---|---|
| `browser.url` | `"{{app.url}}"` | Base URL of `page.goto()`. Takes the placeholders of `app.env`. |
| `browser.name` | `"chromium"` | `"firefox"` or `"webkit"` for Playwright's other browsers (install them with `npx playwright install firefox`). |
| `browser.headless` | `true` | `false` shows the window. `SLICETEST_HEADED=1` does the same for one run. |
| `browser.screenshots` | `node_modules/.cache/slicetest/screenshots` | Where screenshots of failed scenarios go, relative to the config file, or `false`. |

## What it doesn't do

- **Calls the browser makes to third parties.** Stubs answer the app's outbound calls. A script the page loads from another host (a payment widget, analytics, a map) is fetched by the browser for real, and `offline` doesn't apply to the browser. Answer those with Playwright's [`page.route()`](https://playwright.dev/docs/network#modify-requests).
- **YAML scenarios, `slicetest session`, `record` and the MCP server** don't drive a browser. Browser scenarios are TypeScript.
- **Screenshots aren't redacted.** `redact` works on text: the failure output, including the page's URLs and console lines, goes through it, but a screenshot shows whatever the page displayed. Turn them off with `browser.screenshots: false` where the page shows secrets.
- **Visual comparison, traces, video and a test UI** are what Playwright Test offers; slicetest runs the page inside Vitest and has none of them.
