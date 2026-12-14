import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { fixtures } from "../support/paths.js";
import { runFixture } from "../support/run-fixture.js";

const cache = path.join(fixtures, "coverage-gates", "node_modules", ".cache", "slicetest", "openapi-coverage.json");

test.for([
  { source: "file", report: "0/3 documented responses (0%)", error: "OpenAPI coverage 0% is below openapi.minCoverage" },
  { source: "fromApp", report: "0/3 documented responses (0%)", error: "OpenAPI coverage 0% is below openapi.minCoverage" },
  { source: "grpc", report: "0/4 methods (0%)", error: "gRPC coverage 0% is below grpc.minCoverage" },
])("fails a full $source run with a passing scenario and zero coverage", async ({ source, report, error }) => {
  const run = await runFixture("coverage-gates", { env: { COVERAGE_SOURCE: source, COVERAGE_CALLS: "none" } });

  expect(run.tests.get("the app is healthy")?.status, run.output).toBe("passed");
  expect(run.exitCode, run.output).toBe(1);
  expect(run.output).toContain(report);
  expect(run.output).toContain(error);
});

test("compares the threshold with the actual ratio before rounding", async () => {
  const env = { COVERAGE_SOURCE: "file", COVERAGE_CALLS: "two", COVERAGE_MINIMUM: "67" };
  const below = await runFixture("coverage-gates", { env });

  expect(below.tests.get("the app is healthy")?.status, below.output).toBe("passed");
  expect(below.exitCode, below.output).toBe(1);
  expect(below.output).toContain("OpenAPI coverage 2/3 is below openapi.minCoverage (67%)");

  const above = await runFixture("coverage-gates", { env: { ...env, COVERAGE_MINIMUM: "66.5" } });
  expect(above.exitCode, above.output).toBe(0);
}, 120_000);

test("reports zero coverage in a filtered run and preserves the full run's cache", async () => {
  const full = await runFixture("coverage-gates", { env: { COVERAGE_SOURCE: "file", COVERAGE_CALLS: "all" } });
  expect(full.exitCode, full.output).toBe(0);
  const fullCache = await readFile(cache, "utf8");
  expect(JSON.parse(fullCache)).toHaveLength(3);

  const partial = await runFixture("coverage-gates", {
    args: ["-t", "the app is healthy"],
    env: { COVERAGE_SOURCE: "file", COVERAGE_CALLS: "none" },
  });
  expect(partial.exitCode, partial.output).toBe(0);
  expect(partial.output).toContain("0/3 documented responses (0%)");
  expect(partial.output).toContain("partial run: only scenarios matching");
  expect(await readFile(cache, "utf8")).toBe(fullCache);

  const zero = await runFixture("coverage-gates", { env: { COVERAGE_SOURCE: "file", COVERAGE_CALLS: "none" } });
  expect(zero.exitCode, zero.output).toBe(1);
  expect(JSON.parse(await readFile(cache, "utf8"))).toEqual([]);
}, 120_000);

test("fails a full fromApp run when all scenarios skip and the spec cannot be fetched", async () => {
  const run = await runFixture("coverage-gates", { env: { COVERAGE_SOURCE: "fromApp", COVERAGE_CALLS: "skip" } });

  expect(run.tests.get("the app is healthy")?.status, run.output).toBe("skipped");
  expect(run.exitCode, run.output).toBe(1);
  expect(run.output).toContain("couldn't check openapi.minCoverage (100%)");
  expect(run.output).toContain("GET /openapi.yaml");
});

test("fails a full gRPC run when its configured contract cannot be read", async () => {
  const run = await runFixture("coverage-gates", {
    env: { COVERAGE_SOURCE: "grpc", COVERAGE_CALLS: "skip", COVERAGE_PROTO: "missing.proto" },
  });

  expect(run.exitCode, run.output).toBe(1);
  expect(run.output).toContain("couldn't check grpc.minCoverage (100%)");
  expect(run.output).toContain("missing.proto");
});

test("a zero threshold permits a full run with zero coverage", async () => {
  const run = await runFixture("coverage-gates", { env: { COVERAGE_SOURCE: "file", COVERAGE_CALLS: "none", COVERAGE_MINIMUM: "0" } });

  expect(run.tests.get("the app is healthy")?.status, run.output).toBe("passed");
  expect(run.exitCode, run.output).toBe(0);
  expect(run.output).toContain("0/3 documented responses (0%)");
});

test("a filtered fromApp run can skip every scenario without fetching the spec", async () => {
  const run = await runFixture("coverage-gates", {
    args: ["-t", "the app is healthy"],
    env: { COVERAGE_SOURCE: "fromApp", COVERAGE_CALLS: "skip" },
  });

  expect(run.exitCode, run.output).toBe(0);
  expect(run.output).not.toContain("couldn't check openapi.minCoverage");
});
