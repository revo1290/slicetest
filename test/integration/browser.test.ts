import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runFailingFixture, runFixture, type FixtureRun } from "../support/run-fixture.js";

// SQLite and a Node frontend: no container, so this also runs on the macOS and Windows jobs. Needs Playwright's Chromium.

const CREATED = "a poll created in the page is stored and announced";
const CLEAN = "the next scenario starts with an empty database and a fresh browser";
const THROUGH = "the page, through the frontend, shows what the http client wrote to the app";
const FAILING = "the page shows an error and the scenario waits for a poll that never appears";

const passed = (run: FixtureRun, name: string) => expect(run.tests.get(name)?.status, run.tests.get(name)?.message || run.output.slice(-3000)).toBe("passed");

let shots: string;
let frontend: FixtureRun;
let restarting: FixtureRun;
let apiOnly: FixtureRun;
let failing: string;
let noShots: string;

beforeAll(async () => {
  shots = await mkdtemp(path.join(os.tmpdir(), "slicetest-shots-"));
  [frontend, restarting, apiOnly, failing, noShots] = await Promise.all([
    runFixture("browser"),
    runFixture("browser", { env: { BROWSER_RESTART: "1" } }),
    runFixture("browser", { env: { BROWSER_FRONTEND: "none", BROWSER_FILES: "api-only" } }),
    runFailingFixture("browser", { BROWSER_FILES: "failing", BROWSER_SCREENSHOTS: shots }),
    runFailingFixture("browser", { BROWSER_FILES: "failing", BROWSER_SCREENSHOTS: "false" }),
  ]);
}, 240_000);

afterAll(() => rm(shots, { recursive: true, force: true }));

describe("page: a browser against the app and a frontend started by slicetest", () => {
  test("a page drives the frontend, and the scenario checks the rows and the stub calls behind it", () => {
    passed(frontend, CREATED);
    passed(frontend, THROUGH);
  });

  test("each scenario gets a reset database and a browser context without the previous one's storage and cookies", () => {
    passed(frontend, CLEAN);
  });

  test("a frontend that reads {{app.url}} still reaches the app after the app restarts for every scenario", () => {
    passed(restarting, CREATED);
    passed(restarting, CLEAN);
    passed(restarting, THROUGH);
  });

  test("without browser.url, the page opens the app itself", () => {
    passed(apiOnly, "without browser.url the page opens the app");
  });

  test("closing a browser does not break the next scenario", () => {
    passed(apiOnly, "the browser disconnects");
    passed(apiOnly, "a disconnected browser is replaced for the next scenario");
  });
});

describe("page: what a failed browser scenario prints", () => {
  test("the page's address, its requests and console errors, and a screenshot", () => {
    const out = failing;
    expect(out).toMatch(new RegExp(`× .*${FAILING}`));
    expect(out).toMatch(/browser:\n {2}page: http:\/\/127\.0\.0\.1:\d+\//);
    expect(out).toMatch(/POST http:\/\/127\.0\.0\.1:\d+\/api\/polls → 502/);
    expect(out).toContain("console error: creating the poll failed with 502");
    const shot = /screenshot: (.+\.png)/.exec(out)?.[1];
    expect(shot, out.slice(-3000)).toBeDefined();
    expect(path.dirname(shot!)).toBe(shots);
    expect(existsSync(shot!)).toBe(true);
    // The rest of the failure output is still there: the stub call that answered 500.
    expect(out).toContain("slack: POST /hook → 500");
  });

  test("non-ASCII scenario names keep separate screenshots", () => {
    const files = new Set([...failing.matchAll(/screenshot: (.+\.png)/g)].map((match) => match[1]!));
    expect(files.size).toBe(3);
    for (const file of files) expect(existsSync(file)).toBe(true);
  });

  test("an unusable screenshot directory preserves the scenario's error", async () => {
    const file = path.join(shots, "regular-file");
    await writeFile(file, "");
    const out = await runFailingFixture("browser", { BROWSER_FILES: "failing", BROWSER_SCREENSHOTS: file });
    expect(out).toContain("fixture assertion failed");
    expect(out).not.toContain("screenshot:");
  }, 120_000);

  test("screenshots: false takes none", () => {
    expect(noShots).toMatch(new RegExp(`× .*${FAILING}`));
    expect(noShots).toContain("browser:");
    expect(noShots).not.toContain("screenshot:");
  });
});
