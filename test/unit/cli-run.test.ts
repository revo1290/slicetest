import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { packageVersion, parseCliArgs, runOptions } from "../../src/cli/cli-run.js";
import { repoRoot } from "../support/paths.js";

test("run flags become Vitest options, with the output file taken from where the command runs", () => {
  const cwd = path.resolve("/work");
  expect(runOptions({}, cwd)).toEqual({});
  expect(runOptions({ update: true, reporter: ["junit", "default"], "output-file": "out/junit.xml", shard: "2/3" }, cwd)).toEqual({
    update: true,
    // GitLab shows a failed test's file only from this attribute, which Vitest leaves out by default.
    reporters: [["junit", { addFileAttribute: true }], "default"],
    outputFile: path.join(cwd, "out/junit.xml"),
    shard: "2/3",
  });
});

test.each(["x", "0/3", "4/3", "1/"])("rejects --shard %s", (shard) => {
  expect(() => runOptions({ shard })).toThrow(`--shard takes <index>/<count> with 1 ≤ index ≤ count, e.g. --shard 1/3, got "${shard}"`);
});

test("--version and -v are options, and the version is the package's", async () => {
  const { values } = parseCliArgs(["-v"]);
  expect(values.version).toBe(true);
  expect(parseCliArgs(["--version"]).values.version).toBe(true);
  expect(await packageVersion()).toBe(JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")).version);
});

test("an unknown option is named, with the nearest one, instead of node's wording", () => {
  expect(() => parseCliArgs(["--tags", "smoke"])).toThrow("slicetest: unknown option --tags; did you mean --tag? (see npx slicetest --help)");
  expect(() => parseCliArgs(["--reporters", "junit"])).toThrow("did you mean --reporter?");
  expect(() => parseCliArgs(["--zzzzzz"])).toThrow("slicetest: unknown option --zzzzzz (see npx slicetest --help)");
  expect(() => parseCliArgs(["--config"])).toThrow(/^slicetest: .*argument missing/);
});

test("startVitest is called the way the installed Vitest takes it: 4 wants the mode first, 5 doesn't", async () => {
  const { compatStart } = await import("../../src/cli/cli-run.js");
  const seen: unknown[][] = [];
  const fake = (version: string) => ({ version, startVitest: (...args: unknown[]) => (seen.push(args), Promise.resolve(undefined)) }) as never;

  await compatStart(fake("4.1.11"))(["a"], { run: true });
  await compatStart(fake("5.0.2"))(["a"], { run: true });

  expect(seen).toEqual([["test", ["a"], { run: true }], [["a"], { run: true }]]);
});

test("--retry, --shuffle and --seed become Vitest's retry and sequence options", () => {
  expect(runOptions({ retry: "2" })).toEqual({ retry: 2 });
  expect(runOptions({ shuffle: true })).toEqual({ sequence: { shuffle: true } });
  expect(runOptions({ shuffle: true, seed: "1234" })).toEqual({ sequence: { shuffle: true, seed: 1234 } });
  expect(() => runOptions({ retry: "x" })).toThrow('--retry takes a whole number of retries, e.g. --retry 2, got "x"');
  expect(() => runOptions({ seed: "1" })).toThrow("--seed goes with --shuffle");
  expect(() => runOptions({ shuffle: true, seed: "-1" })).toThrow('--seed takes a positive whole number, got "-1"');
  expect(parseCliArgs(["--shuffle", "--seed", "7", "--retry", "1"]).values).toMatchObject({ shuffle: true, seed: "7", retry: "1" });
});

test("--bail, --repeats and --timeout become Vitest's bail, repeats and testTimeout", () => {
  expect(runOptions({ bail: "1" })).toEqual({ bail: 1 });
  expect(runOptions({ repeats: "4" })).toEqual({ repeats: 4 });
  expect(runOptions({ timeout: "30000" })).toEqual({ testTimeout: 30000 });
  expect(parseCliArgs(["--bail", "2", "--repeats", "3", "--timeout", "9000"]).values).toMatchObject({ bail: "2", repeats: "3", timeout: "9000" });
  expect(() => runOptions({ bail: "0" })).toThrow('--bail takes a positive whole number of failures, e.g. --bail 1, got "0"');
  expect(() => runOptions({ bail: "x" })).toThrow('--bail takes a positive whole number of failures');
  expect(() => runOptions({ repeats: "0" })).toThrow('--repeats takes a positive whole number of extra runs, e.g. --repeats 5, got "0"');
  expect(() => runOptions({ timeout: "0" })).toThrow('--timeout takes a positive number of milliseconds, e.g. --timeout 20000, got "0"');
  expect(() => runOptions({ timeout: "5s" })).toThrow('--timeout takes a positive number of milliseconds');
});

test("--failed runs the files and names that failed last, and refuses filters of its own", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const { updateLastFailed, namePattern } = await import("../../src/runner/last-failed.js");
  const { failedSelection } = await import("../../src/cli/cli-run.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-cli-failed-"));
  try {
    expect(await failedSelection(root, { failed: true }, [])).toEqual({ message: "slicetest: no scenario failed in the last run, so there is nothing to run again." });
    const file = path.join(root, "a.scenario.yaml");
    await writeFile(file, "");
    await updateLastFailed(root, [{ file, name: "checkout", state: "failed" }]);
    expect(await failedSelection(root, { failed: true }, [])).toEqual({ filters: [file], name: namePattern(["checkout"]), message: "slicetest: running the 1 scenario(s) that failed last time." });
    expect(await failedSelection(root, {}, ["polls"])).toEqual({ filters: ["polls"] });
    await expect(failedSelection(root, { failed: true, name: "x" }, [])).rejects.toThrow("slicetest: --failed chooses the scenarios itself; leave out -t and file filters");
    await expect(failedSelection(root, { failed: true }, ["polls"])).rejects.toThrow("leave out -t and file filters");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--failed is an option", () => {
  expect(parseCliArgs(["--failed"]).values.failed).toBe(true);
});
