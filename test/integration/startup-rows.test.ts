import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { loadConfigFile } from "../../src/runner/vitest-plugin.js";
import { control, serveSession, waitForSession, type SessionState } from "../../src/session/session-cli.js";
import { fixtures } from "../support/paths.js";
import { runFixture } from "../support/run-fixture.js";

test("rows the app wrote while starting are named once, with the two ways to keep them", async () => {
  const run = await runFixture("startup-rows");

  expect([...run.tests.values()].map((t) => t.status)).toEqual(["passed", "passed"]);
  const notices = run.output.match(/slicetest: the app wrote rows at start-up[^\n]*/g) ?? [];
  // Two files start the app twice, and the migration's own row in `roles` isn't counted.
  expect(notices).toEqual(["slicetest: the app wrote rows at start-up (users: 1). They are emptied before every scenario; put them in db.seed, or keep the table with db.keep."]);
});

test("a project whose app writes nothing at start-up gets no notice", async () => {
  const run = await runFixture("data-seed");

  expect(run.exitCode).toBe(0);
  expect(run.output).not.toContain("wrote rows at start-up");
});

// A session prints to its log, so the notice has to come back with `session start`.
test("a session hands the notice to whoever started it", async () => {
  const fixture = path.join(fixtures, "startup-rows");
  const config = path.join(fixture, "slicetest.config.yaml");
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-startup-session-"));
  const setup = { stateFile: path.join(dir, "ready.json"), token: randomBytes(16).toString("hex"), configFile: config };
  const served = serveSession(config, loadConfigFile(fixture, "slicetest.config.yaml"), setup);
  try {
    const state = await waitForSession(setup.stateFile, served);
    expect(state.notes).toEqual([expect.stringContaining("the app wrote rows at start-up (users: 1)")]);
    await control({ ...state, token: setup.token } as SessionState, "stop").catch(() => {});
    await served;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
