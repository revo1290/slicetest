# The same check over HTTP and in a browser

What a [browser scenario](../../docs/browser.md) costs next to an HTTP one, on one small app, with the raw numbers kept. **This page gives no verdict.** It is one machine and one app with a page that has one form; it shows what can be measured and what the data looks like. Raw data: [`results/`](results/).

## What is compared

The app is a JSON API (`api.mjs`, SQLite) and a frontend (`web.mjs`) that serves a page with a form and forwards `/api/polls` to the API through `{{app.url}}`. The frontend is one of `services`, and the browser opens it (`browser.url: "{{service.web}}"`).

Both files check the same thing ten times (`scenario.each`): creating a poll stores one row and sends Slack one message with its title, and the list shows the poll.

| | `api.scenario.ts` (`slicetest`) | `browser.scenario.ts` (`slicetest/browser`) |
|---|---|---|
| Creates the poll | `http.post("/api/polls")` to the API | fills the form and clicks Create in the page, which posts through the frontend |
| Sees the list | `http.get("/api/polls")` | waits for the list item in the page |
| Then, the same | `toHaveRow("polls", …)`, `toHaveReceived("POST", "/hook", …)` | the same |

The HTTP side doesn't go through the frontend or run the page's script; the browser side does both. That is the difference the numbers show, not the cost of slicetest.

## Run it

```sh
npx playwright install chromium
node examples/browser-vs-api/measure.mjs     # RUNS=5 SCENARIOS=10; writes results/<date>-measure.json
npx vitest run --config examples/browser-vs-api/vitest.config.ts   # the scenarios alone
```

It runs the source through Vitest (no build needed), each kind's file on its own, one untimed run of each first, then `RUNS` runs alternating the two.

## Setup measured (2026-12-14)

| | |
|---|---|
| Machine | A Claude Code on the web cloud container: Intel Xeon @ 2.30 GHz, 4 cores, 16 GiB, Linux 6.18 (x64) |
| Load | Load average 0.39 at the start, 1.00 at the end (from the measurement itself; nothing else heavy ran) |
| Versions | Node 22.23.5, Vitest 5.1.2, Playwright 1.63.0 with its Chromium (headless) |
| Database | SQLite (`node:sqlite`): no container and no server, so neither is in the numbers |
| n | 5 runs per kind, 10 scenarios per run: 5 first scenarios and 45 others per kind |

## Results

Wall-clock milliseconds, median (min – max). n is small and the machine is one cloud container: read these as ranges.

| | Run of the file (10 scenarios) | First scenario of the file | Each other scenario |
|---|---|---|---|
| HTTP | 1360 (1150 – 1379) | 62 (60 – 68) | 27 (25 – 40) |
| Browser | 3123 (2887 – 3335) | 611 (526 – 695) | 162 (144 – 185) |

A run includes Vitest's start, the app's and the frontend's start and the teardown; a scenario's time is Vitest's duration of the test, which includes slicetest's reset before it and its checks after it.

What the numbers say, and no more:

- After the first, a browser scenario took about six times as long as the HTTP one (162 against 27 ms, medians). How that splits between the frontend, rendering, Playwright's waiting and the new browser context per scenario wasn't measured.
- The first browser scenario of a file took about 0.6 s, of which most is starting Chromium (it starts once per file, or once per worker with `app.scope: worker`).
- Only one page with one form was measured. A real frontend loads more (a framework, a bundle, fonts), and a dev server compiles on the first request, so its scenarios will take longer; this page doesn't say how much.
