import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { writeReport, type ScenarioRecord } from "../../src/reporting/report.js";
import { runFailingFixture, runFixture } from "../support/run-fixture.js";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-report-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const page = (name: string) => readFile(path.join(dir, name, "index.html"), "utf8");
const records = async (name: string) => {
  const files = (await readdir(path.join(dir, name, "data"))).filter((f) => f.endsWith(".json"));
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(path.join(dir, name, "data", f), "utf8")) as ScenarioRecord));
};

describe("a run that passes", () => {
  beforeAll(async () => {
    const run = await runFixture("graphql", { env: { SLICETEST_REPORT: path.join(dir, "passing") } });
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain("slicetest: report of 6 scenarios written to");
  }, 120_000);

  test("names every scenario with its status, and the calls it made in order", async () => {
    const html = await page("passing");
    expect(html).toContain("<title>slicetest report: all passed</title>");
    expect(html).toContain("a GraphQL request, answered by a GraphQL stub");
    expect(html).toContain("graphql.scenario.yaml");
    const all = await records("passing");
    expect(all).toHaveLength(6);
    expect(all.every((r) => r.status === "passed")).toBe(true);
    const graphql = all.find((r) => r.name === "a GraphQL request, answered by a GraphQL stub")!;
    // The request to the app, then what the app asked the stub while answering it.
    expect(graphql.events.map((e) => [e.kind, e.target])).toEqual([["http", "app"], ["stub", "github"]]);
    expect(graphql.events[1]!.title).toContain("CreateIssue");
    expect(graphql.events[1]!.request?.body).toContain("CreateIssue");
  });

  test("a rerun into the same directory holds only that run's scenarios", async () => {
    // Its own directory: rerunning into "passing" would leave the other tests a failed run to read.
    await runFixture("graphql", { env: { SLICETEST_REPORT: path.join(dir, "rerun") } });
    await runFailingFixture("failing", { SLICETEST_REPORT: path.join(dir, "rerun") });
    const names = (await records("rerun")).map((r) => r.name);
    expect(names).not.toContain("a GraphQL request, answered by a GraphQL stub");
    expect(names).toContain("unmatched stub call");
  }, 120_000);
});

describe("a run that fails", () => {
  beforeAll(async () => {
    await runFailingFixture("failing", { SLICETEST_REPORT: path.join(dir, "failing") });
  }, 120_000);

  test("opens the failures with their message, and keeps the output slicetest printed", async () => {
    const html = await page("failing");
    expect(html).toMatch(/<title>slicetest report: \d+ failed<\/title>/);
    const unmatched = (await records("failing")).find((r) => r.name === "unmatched stub call")!;
    expect(unmatched.status).toBe("failed");
    expect(unmatched.events.map((e) => [e.kind, e.target, e.ok])).toEqual([["http", "app", false], ["stub", "mail", false]]);
    expect(html).toContain("slicetest: the app called stubbed services with no matching route");
    expect(html).toContain("stub calls with no matching route");
  });
});

test("the page is one self-contained file that fetches nothing", async () => {
  const out = path.join(dir, "cli");
  await runFixture("graphql", { env: { SLICETEST_REPORT: out } });
  const html = await readFile(path.join(out, "index.html"), "utf8");
  // Works offline and under a strict policy: nothing is fetched, and only the page's own script runs.
  expect(html).not.toMatch(/(?:src|href)=["']https?:/);
  expect(html).toMatch(/<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-[A-Za-z0-9+/=]+'">/);
});

test("the trace attributes database changes to the right YAML step without changing user checkpoints", async () => {
  const run = await runFixture("sqlite", { args: ["-t", "^yaml against sqlite$"], env: { SLICETEST_REPORT: path.join(dir, "steps") } });
  expect(run.exitCode, run.output).toBe(0);
  const [item] = await records("steps");
  expect(item?.steps?.map(({ line, db }) => [line, Object.keys(db ?? {})])).toEqual([
    [4, ["authors"]],
    [6, []],
    [7, ["posts"]],
    [10, []],
  ]);
  expect(item?.steps?.every((step) => step.end >= step.at)).toBe(true);
  expect(await page("steps")).toContain("sqlite.scenario.yaml:7");
}, 120_000);

test("a failed step includes its location and a masked error, and keeps its changes", async () => {
  await runFailingFixture("redact", { SLICETEST_REPORT: path.join(dir, "masked") });
  const all = await records("masked");
  const yaml = all.find((r) => r.name === "yaml wrong token");
  expect(yaml?.steps?.find((step) => step.line === 7)?.db?.users?.inserted).toHaveLength(1);
  expect(yaml?.steps?.find((step) => step.line === 7)?.error).toContain("response JSON");
  expect(JSON.stringify(yaml)).not.toContain("S3CRET");
  expect(yaml?.activity?.some((event) => event.kind === "log" && event.at > 0)).toBe(true);
}, 120_000);

test("retention keeps a failed run even when no scenario failed, and clears a later passing run", async () => {
  const out = path.join(dir, "retained");
  await writeReport(out, "0.0.0", new Date(), { retainOnFailure: true, failedRun: true });
  expect(await page("retained")).toContain("<title>slicetest report: run failed</title>");
  expect(JSON.parse(await readFile(path.join(out, "trace.json"), "utf8"))).toMatchObject({ schemaVersion: 1, failedRun: true });
  await writeReport(out, "0.0.0", new Date(), { retainOnFailure: true, failedRun: false });
  await expect(page("retained")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(path.join(out, "trace.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});
