import { beforeAll, expect, test } from "vitest";
import { runFixture, type FixtureRun } from "../support/run-fixture.js";

let full: FixtureRun;

beforeAll(async () => {
  full = await runFixture("spec-from-app", { args: ["--maxWorkers", "2"], env: { FAIL_APP_CONTRACT: "1" } });
}, 120_000);

test("parallel workers check their responses against the spec the app serves", () => {
  expect(full.tests.get("a response that matches the spec the app serves")?.status, full.output).toBe("passed");
  expect(full.tests.get("another read of the item")?.status, full.output).toBe("passed");
  const broken = full.tests.get("a response that breaks it");
  expect(broken?.status, full.output).toBe("failed");
  expect(broken?.message).toMatch(/app: GET \/items\/\{id\} → 200: \/id must be integer/);
});

test("coverage is reported against that spec, and minCoverage applies", () => {
  expect(full.output).toContain("slicetest: OpenAPI coverage (GET /v3/api-docs): 1/2 documented responses (50%)\n  operations: 1 with a covered response, 0 with none yet.");
  // Not a line per operation: that list runs to hundreds of lines on a large API and pushes the failures off the screen.
  expect(full.output).not.toMatch(/GET\s+\/items\/\{id\}\s+200 ✓/);
  expect(full.output).toContain("OpenAPI coverage 50% is below openapi.minCoverage (100%)");
});

test("an otherwise passing full run fails when it misses documented responses", async () => {
  const run = await runFixture("spec-from-app");
  expect(run.exitCode).toBe(1);
  expect(run.tests.get("a response that matches the spec the app serves")?.status).toBe("passed");
  expect(run.tests.get("another read of the item")?.status).toBe("passed");
  expect(run.output).toContain("OpenAPI coverage 50% is below openapi.minCoverage (100%)");
});

test.for([
  { reason: "only scenarios matching", args: ["-t", "matches the spec"] },
  { reason: "only tags smoke", env: { SLICETEST_TAGS: "smoke" } },
  { reason: "1 of 2 files", args: ["items.scenario.yaml"] },
  { reason: "one shard", args: ["--shard", "1/2"] },
])("reports coverage without enforcing its minimum for a partial run ($reason)", async ({ reason, args, env }) => {
  const run = await runFixture("spec-from-app", { args, env });
  expect([...run.tests.values()].map((scenario) => scenario.status).filter((status) => status === "passed")).toHaveLength(1);
  expect(run.exitCode).toBe(0);
  expect(run.output).toContain(`partial run: ${reason}`);
  expect(run.output).not.toContain("is below openapi.minCoverage");
});

test("reports coverage without enforcing its minimum after bail stops the run", async () => {
  const run = await runFixture("spec-from-app", { args: ["--bail", "1", "--maxWorkers", "1"], env: { FAIL_APP_CONTRACT: "1" } });
  expect(run.exitCode).toBe(1);
  expect(run.tests.get("a response that matches the spec the app serves")?.status).toBe("passed");
  expect(run.tests.get("a response that breaks it")?.status).toBe("failed");
  expect(run.output).toContain("partial run: stopped by --bail after a failure");
  expect(run.output).not.toContain("is below openapi.minCoverage");
});
