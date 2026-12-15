import { expect, test } from "vitest";
import { runFixture } from "../support/run-fixture.js";

test("a stub on api.clerk.com serves the auth issuer's keys, so a YAML scenario can sign in", async () => {
  const run = await runFixture("clerk");

  expect([...run.tests.values()].map((t) => [t.status, t.message])).toEqual([["passed", ""], ["passed", ""]]);
}, 120_000);
