import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { failedRun, lastFailedFile, namePattern, updateLastFailed } from "../../src/runner/last-failed.js";
import { runFixture } from "../support/run-fixture.js";
import { fixtures } from "../support/paths.js";

test("the name pattern matches exactly the failed scenarios' names, whatever they contain", () => {
  const re = new RegExp(namePattern(["fails (with a+b?) in its name", "x$y"]));
  expect(re.test("fails (with a+b?) in its name")).toBe(true);
  // Vitest 5 joins suite names with " > "; the scenario's own name comes last either way.
  expect(re.test("checkout > fails (with a+b?) in its name")).toBe(true);
  expect(re.test("x$y")).toBe(true);
  expect(re.test("fails (with ab) in its name")).toBe(false);
  expect(re.test("it fails (with a+b?) in its name too")).toBe(false);
  expect(re.test("prefixfails (with a+b?) in its name")).toBe(false);
});

test("a run updates the scenarios it ran and leaves the others as they were", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-last-failed-"));
  try {
    const a = path.join(root, "a.scenario.yaml");
    const b = path.join(root, "b.scenario.yaml");
    await writeFile(a, "");
    await writeFile(b, "");
    await updateLastFailed(root, [
      { file: a, name: "one", state: "failed" },
      { file: a, name: "two", state: "passed" },
      { file: b, name: "three", state: "failed" },
    ]);
    expect(await failedRun(root)).toEqual({ files: [a, b], pattern: namePattern(["one", "three"]), count: 2 });

    // Only b ran, and its scenario passes now; a's failure stays.
    await updateLastFailed(root, [{ file: b, name: "three", state: "passed" }]);
    expect(await failedRun(root)).toEqual({ files: [a], pattern: namePattern(["one"]), count: 1 });

    // Skipped scenarios say nothing; a deleted file is forgotten.
    await updateLastFailed(root, [{ file: a, name: "one", state: "skipped" }]);
    expect((await failedRun(root))?.count).toBe(1);
    await rm(a);
    expect(await failedRun(root)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a scenario that was renamed or deleted leaves the list once its file has run again", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-last-failed-"));
  try {
    const a = path.join(root, "a.scenario.yaml");
    await writeFile(a, "");
    await updateLastFailed(root, [{ file: a, name: "old name", state: "failed" }]);
    // Every scenario the file holds is in a run's results, the filtered ones as skipped.
    await updateLastFailed(root, [{ file: a, name: "new name", state: "skipped" }]);
    expect(await failedRun(root)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("without a previous run there is nothing to rerun", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-last-failed-"));
  try {
    expect(await failedRun(root)).toBeUndefined();
    await writeFile(path.join(root, "x"), "");
    await expect(readFile(lastFailedFile(root))).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a run records its failed scenarios, and running only those runs nothing else", async () => {
  const root = path.join(fixtures, "last-failed");
  await rm(lastFailedFile(root), { force: true });

  const first = await runFixture("last-failed");
  expect([...first.tests].map(([n, t]) => [n, t.status])).toEqual([
    ["passes", "passed"],
    ["fails (with a+b?) in its name", "failed"],
    ["passes too", "passed"],
  ]);
  const failed = await failedRun(root);
  expect(failed).toEqual({ files: [path.join(root, "a.scenario.yaml")], pattern: namePattern(["fails (with a+b?) in its name"]), count: 1 });

  const again = await runFixture("last-failed", { args: [...failed!.files, "-t", failed!.pattern], env: { LAST_FAILED_FIXED: "1" } });
  expect([...again.tests].filter(([, t]) => t.status !== "skipped").map(([n, t]) => [n, t.status])).toEqual([["fails (with a+b?) in its name", "passed"]]);
  expect(await failedRun(root)).toBeUndefined();
}, 120_000);

test("an app that doesn't start fails every scenario of the file, and those are what --failed runs", async () => {
  const root = path.join(fixtures, "last-failed");
  await rm(lastFailedFile(root), { force: true });

  const crashed = await runFixture("last-failed", { env: { LAST_FAILED_CRASH: "1" } });
  expect(crashed.exitCode).not.toBe(0);
  const failed = await failedRun(root);
  expect(failed?.files.sort()).toEqual([path.join(root, "a.scenario.yaml"), path.join(root, "b.scenario.yaml")]);
  expect(failed?.count).toBe(3);

  // Filtered out by -t: not run, so not failed, even though the file failed to start.
  await rm(lastFailedFile(root), { force: true });
  await runFixture("last-failed", { env: { LAST_FAILED_CRASH: "1" }, args: ["-t", "^passes too$"] });
  expect((await failedRun(root))?.count).toBe(1);
}, 120_000);
