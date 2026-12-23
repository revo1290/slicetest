import { expect, test } from "vitest";
import { runFailingFixture } from "../support/run-fixture.js";

// slicetest's own files and the test runner's, as a frame of a stack trace names them.
const internal = /(?:src|dist)\/(?:runner|scenario-yaml|assertions|database|protocols|config|stubs|environment)\/|node_modules\/vitest\/|node:internal/;

test("a failed step shows what the user wrote, not the frames of slicetest and the test runner", async () => {
  const output = await runFailingFixture("failing");

  expect(output).toContain("failing.scenario.yaml:11 (yaml wrong status, step 1: GET /)");
  // A frame in the user's own scenario file is what a stack trace is for, and stays.
  expect(output).toContain("failing.scenario.ts:20:40");
  expect(output.split("\n").filter((line) => internal.test(line))).toEqual([]);
}, 120_000);

test("a mistake in a scenario file is named by the message alone", async () => {
  const output = await runFailingFixture("bad-input");

  expect(output).toContain('unknown key "jsn" in expect');
  expect(output).toContain("$notContains");
  expect(output).toContain("expected");
  expect(output.split("\n").filter((line) => internal.test(line))).toEqual([]);
  // A file that doesn't parse fails inside Vite's transform, which adds its plugin, file and frames.
  expect(output).not.toMatch(/Plugin:|File:|node_modules\/vite\//);
}, 120_000);

test("a migration that fails fails the run with its message, not as an unhandled error with frames", async () => {
  const output = await runFailingFixture("bad-migration");

  expect(output).toContain("db.migrate.sql: bad.sql: syntax error at end of input");
  expect(output).not.toContain("Unhandled");
  expect(output).not.toContain("Serialized Error");
  expect(output.split("\n").filter((line) => internal.test(line))).toEqual([]);
}, 120_000);
