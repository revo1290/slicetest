import { expect, test } from "vitest";
import { runFailingFixture } from "../support/run-fixture.js";

test("an app that dies after its readiness check shows how it exited and what it printed before the scenario", async () => {
  const output = await runFailingFixture("crash-after-ready");
  expect(output).toMatch(/GET \/: (connection refused|the app closed the connection)/);
  expect(output).toMatch(/the app exited \(code 1, signal null\)/);
  expect(output).toContain('runner failed: relation "users" does not exist');
}, 120_000);
