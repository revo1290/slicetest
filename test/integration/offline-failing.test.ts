import { expect, test } from "vitest";
import { runFailingFixture } from "../support/run-fixture.js";

test("a step that fails after offline refused a host names the host in the scenario's diagnostics", async () => {
  const output = await runFailingFixture("offline-failing");
  expect(output).toContain("expected GET /feed to respond 200, got 502");
  expect(output).toMatch(/calls refused by `offline` \(no stub answers these hosts; add them to a stub's `hosts`\):\n {2}feeds\.unstubbed\.test\n/);
}, 120_000);
