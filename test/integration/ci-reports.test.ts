// What a failed run leaves for CI systems other than GitHub Actions (that one: ci.test.ts).
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { azureIssue, codeQuality, failureSummary, scenarioSummary, type RunFailure } from "../../src/reporting/ci.js";
import { runFailingFixture, runFixture } from "../support/run-fixture.js";
import { repoRoot } from "../support/paths.js";

let dir = "";
beforeAll(async () => void (dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-ci-reports-"))));
afterAll(() => rm(dir, { recursive: true, force: true }));

// The run of this repository on GitHub Actions must not decide what the fixture runs print.
const elsewhere = { GITHUB_ACTIONS: "", GITHUB_STEP_SUMMARY: "", GITHUB_WORKSPACE: "" };
type Issue = { description: string; check_name: string; fingerprint: string; severity: string; location: { path: string; lines: { begin: number } } };
const issues = async (file: string) => JSON.parse(await readFile(file, "utf8")) as Issue[];

describe("the Code Quality report", () => {
  const failure = (over: Partial<RunFailure> = {}): RunFailure => ({ file: "/repo/a.scenario.yaml", line: 12, scenario: "votes", message: "expected 200\ngot 500", ...over });
  const env = { CI_PROJECT_DIR: "/repo" };

  test("has the fields GitLab requires, with a path from the repository's root", () => {
    expect(codeQuality([failure()], env)).toEqual([
      { description: "votes: expected 200 got 500", check_name: "slicetest", fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), severity: "major", location: { path: "a.scenario.yaml", lines: { begin: 12 } } },
    ]);
  });

  test("a failure keeps its fingerprint when it moves or its message changes, so GitLab doesn't count it as new", () => {
    const [before] = codeQuality([failure()], env);
    const [after] = codeQuality([failure({ line: 40, message: "expected 200, got 502" })], env);
    expect(after!.fingerprint).toBe(before!.fingerprint);
  });

  test("two scenarios with one name have different fingerprints", () => {
    const all = codeQuality([failure(), failure({ line: 30 }), failure({ scenario: "other" })], env);
    expect(new Set(all.map((i) => i.fingerprint)).size).toBe(3);
  });

  test("lists YAML failures on their step's line and TypeScript ones on the line of the scenario file", async () => {
    const file = path.join(dir, "sub/quality.json");
    const output = await runFailingFixture("failing", { ...elsewhere, CI_PROJECT_DIR: repoRoot, SLICETEST_CODE_QUALITY: file });
    const found = await issues(file);
    const of = (name: string) => found.find((i) => i.description.startsWith(`${name}: `));
    expect(of("yaml wrong status")).toMatchObject({ location: { path: "test/fixtures/failing/failing.scenario.yaml", lines: { begin: 11 } } });
    expect(of("yaml wrong status")!.description).toContain("expected GET / to respond 201, got 200");
    const ts = of("a failing assertion prints requests and this scenario's app output")!;
    expect(ts.location.path).toBe("test/fixtures/failing/failing.scenario.ts");
    const source = (await readFile(path.join(repoRoot, ts.location.path), "utf8")).split("\n");
    expect(source[ts.location.lines.begin - 1]).toContain("418");
    expect(found).toHaveLength(Number(/Tests\s+(\d+) failed/.exec(output)![1]));
  }, 120_000);

  test("is an empty list when every scenario passed, so GitLab can tell what was fixed", async () => {
    const file = path.join(dir, "passed.json");
    const run = await runFixture("no-db", { env: { ...elsewhere, SLICETEST_CODE_QUALITY: file } });
    expect(run.exitCode, run.output).toBe(0);
    expect(await issues(file)).toEqual([]);
  }, 120_000);

  test("a run that failed before any scenario isn't reported as clean", async () => {
    const file = path.join(dir, "setup.json");
    await runFailingFixture("bad-migration", { ...elsewhere, SLICETEST_CODE_QUALITY: file });
    const found = await issues(file);
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]!.description).toMatch(/migrat/i);
  }, 120_000);

  test("holds no secret", async () => {
    const file = path.join(dir, "redacted.json");
    await runFailingFixture("redact", { ...elsewhere, SLICETEST_CODE_QUALITY: file });
    const text = await readFile(file, "utf8");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain("S3CRET");
  }, 120_000);
});

test("a backslash before a pipe doesn't end a summary's table cell", () => {
  const failure = { file: "/repo/a.scenario.yaml", line: 1, scenario: "a\\|b", message: "C:\\x" };
  const env = { GITHUB_WORKSPACE: "/repo" };
  expect(scenarioSummary([failure], env)).toContain("| a\\\\\\|b | C:\\\\x |");
  expect(failureSummary([{ ...failure, step: "s" }], env)).toContain("| a\\\\\\|b | s | C:\\\\x |");
});

describe("on Azure Pipelines", () => {
  test("a logging command escapes what would end it or its properties", () => {
    expect(azureIssue("error", "50% done\nnext", { file: "a;b].yaml", line: 3, title: "x" })).toBe("##vso[task.logissue type=error;sourcepath=a%3Bb%5D.yaml;linenumber=3]x: 50% done%0Anext");
    expect(azureIssue("warning", "plain")).toBe("##vso[task.logissue type=warning]plain");
  });

  test("failed scenarios are logged as issues on their line, and a summary is attached", async () => {
    const temp = await mkdtemp(path.join(dir, "agent-"));
    const output = await runFailingFixture("failing", { ...elsewhere, TF_BUILD: "True", BUILD_SOURCESDIRECTORY: repoRoot, AGENT_TEMPDIRECTORY: temp });
    expect(output).toMatch(/^##vso\[task\.logissue type=error;sourcepath=test\/fixtures\/failing\/failing\.scenario\.yaml;linenumber=11\]yaml wrong status: .*expected GET \/ to respond 201, got 200/m);
    // Vitest annotates TypeScript tests on GitHub only.
    expect(output).toMatch(/^##vso\[task\.logissue type=error;sourcepath=test\/fixtures\/failing\/failing\.scenario\.ts;linenumber=\d+\]a failing assertion/m);
    expect(output).not.toMatch(/^::error/m);
    const file = /^##vso\[task\.uploadsummary\](.+)$/m.exec(output)![1]!.trim();
    expect(path.dirname(file)).toBe(temp);
    expect(await readFile(file, "utf8")).toContain("| `test/fixtures/failing/failing.scenario.yaml:11` | yaml wrong status |");
  }, 120_000);

  test("a run that passed attaches nothing when there is nothing to say", async () => {
    const temp = await mkdtemp(path.join(dir, "agent-"));
    const run = await runFixture("no-db", { env: { ...elsewhere, TF_BUILD: "True", AGENT_TEMPDIRECTORY: temp } });
    expect(run.output).not.toContain("##vso");
    expect(await readdir(temp)).toEqual([]);
  }, 120_000);
});
