import { expect, test } from "vitest";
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
