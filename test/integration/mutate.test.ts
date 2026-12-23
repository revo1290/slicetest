import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { fixtures } from "../support/paths.js";
import { runFailingFixture, runFixture, type FixtureRun } from "../support/run-fixture.js";

const mutate = (files?: string, env: Record<string, string> = {}, args: string[] = []) => runFixture("mutate", { args, env: { SLICETEST_MUTATE: "1", ...(files ? { MUTATE_FILES: files } : {}), ...env } });
const snapshot = path.join(fixtures, "mutate/__snapshots__/odd.scenario.ts.snap");

let dir: string;
let all: FixtureRun;
let thin: FixtureRun;
let summary: string;
let before: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-mutate-"));
  before = await readFile(snapshot, "utf8");
  const file = path.join(dir, "summary.md");
  [all, thin] = await Promise.all([mutate(), mutate("thin.scenario.yaml", { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: file, SLICETEST_REPORT: path.join(dir, "report") })]);
  summary = await readFile(file, "utf8");
}, 120_000);

afterAll(() => rm(dir, { recursive: true, force: true }));

test("a suite that checks next to nothing is told which bugs of the app it would let through, and what to add", () => {
  expect(thin.output).toContain(`slicetest: the scenarios notice 1 of 13 bugs (7%). They all still pass when the app does this:

POST /orders → 201
  ✗ leaves id, item, createdAt out of the response
    check  expect: { json: { id: 1, item: tea, createdAt: { $type: string } } }
  ✗ doesn't store the new lines row
  ✗ stores another note in lines
    check  - { db: lines, where: { note: first of tea }, expect: { count: 1 } }
  ✗ doesn't store the new orders row
  ✗ stores another item, qty in orders
    check  - { db: orders, where: { item: tea, qty: 2 }, expect: { count: 1 } }
  tried in thin.scenario.yaml (an order is accepted)

pay: POST /charges
  ✗ never makes the call
  ✗ makes the call twice
  ✗ sends another item, amount
    check  - { received: pay, call: POST /charges, times: 1, when: { form: { item: tea, amount: "200" } } }
  tried in thin.scenario.yaml (an order is accepted)
`);
});

test("bugs that nothing notices don't fail the run, and those that are noticed aren't reported as failures", async () => {
  expect(thin.exitCode).toBe(0);
  expect(all.exitCode).toBe(0);
  expect([...all.tests.values()].map((t) => t.status)).toEqual(Array(7).fill("passed"));
  expect(all.output).not.toContain("--- slicetest ---");
  expect(thin.output).not.toContain("::error");
  expect(summary).toContain("### slicetest: the scenarios notice 1 of 13 bugs (7%)");
  expect(summary).not.toContain("failed YAML step");
  // The report is of the scenario as it is, once.
  const report = await readFile(path.join(dir, "report/index.html"), "utf8");
  expect(report).toContain("an order is accepted");
});

test("a bug another file's scenario notices isn't held against the thin one", () => {
  const missed = all.output.slice(all.output.indexOf("the scenarios notice"));
  expect(missed).not.toContain("POST /orders → 201");
  expect(missed).not.toContain("pay: POST /charges");
  // Neither is one the schema rules out: `status` has a CHECK, `order_id` a foreign key.
  expect(missed).not.toContain("status");
});

test("what is left is what no scenario checks", () => {
  expect(all.output).toContain("DELETE /orders/:id → 204\n  ✗ answers 500 instead of 204\n    check  expect(res).toHaveStatus(204);\n  ✗ doesn't delete the orders row\n    check  await expect(db).toHaveRow(\"orders\", { id: 1 }, 0);\n");
  expect(all.output).toContain("GET /orders → 200\n  ✗ leaves items[].id out of the response\n  tried in");
  expect(all.output).not.toContain("POST /orders/:id/pay");
});

test("a scenario that can't pass twice is named instead of judged", () => {
  expect(all.output).toContain("Not tried:\n  odd.scenario.ts (a scenario that only passes the first time): it failed when run a second time with nothing changed: expected { visits: 2 } to deeply equal { visits: 1 }");
});

test("snapshots are compared, not rewritten", async () => {
  expect(await readFile(snapshot, "utf8")).toBe(before);
  expect(all.output).toContain("GET /page → 200\n  ✗ answers 500 instead of 200");
  expect(all.output).not.toContain("answers with an empty body");
});

/** What the report says of `file`'s own endpoints: thin.scenario.yaml runs along, as every *.scenario.yaml does. */
const missedAt = (run: FixtureRun, at: string) => run.output.split("\n\n").find((part) => part.startsWith(`${at}\n`));

test("a scenario that counts its assertions passes, and its count notices bugs in the reruns", async () => {
  const run = await mutate("counted.case.ts");
  expect(run.tests.get("counts its assertions")).toEqual({ status: "passed", message: "" });
  expect(run.exitCode).toBe(0);
  expect(run.output).not.toContain("Not tried:");
  expect(missedAt(run, "POST /orders → 400")).toBeUndefined();
  expect(missedAt(run, "GET /page → 200")).toContain("answers 500 instead of 200\n");
}, 60_000);

test("a scenario with a failed expect.soft fails with that alone, and isn't judged", async () => {
  const run = await mutate("soft.case.ts");
  const { status, message } = run.tests.get("fails softly")!;
  expect(status).toBe("failed");
  expect(message).toContain("to deeply equal { hello: 'nobody' }");
  expect(message).not.toContain("TypeError");
  expect(missedAt(run, "GET /greeting → 200")).toBeUndefined();
}, 60_000);

test("a limit in the app's memory that the reruns use up isn't taken for a bug being noticed", async () => {
  const run = await mutate("quota.case.ts");
  expect(run.exitCode).toBe(0);
  expect(missedAt(run, "GET /greeting → 200")).toContain("✗ leaves hello out of the response");
}, 60_000);

test("what a scenario cleans up with onTestFinished is cleaned up before it runs again", async () => {
  const run = await mutate("cleanup.case.ts");
  expect(run.exitCode).toBe(0);
  expect(run.output).not.toContain("Not tried:");
  expect(missedAt(run, "GET /greeting → 200")).toBe("GET /greeting → 200\n  ✗ answers 500 instead of 200\n    check  expect(res).toHaveStatus(200);\n  tried in cleanup.case.ts (closes its own server when it is through)");
}, 60_000);

test("the reason a scenario wasn't judged doesn't print its secrets", async () => {
  const run = await mutate("secret.case.ts");
  expect(run.output).toContain("secret.case.ts (gets the same password): it failed when run a second time");
  expect(run.output).not.toContain("pw-");
}, 60_000);

test("SLICETEST_MIN_SCORE fails a full run below it, and a filtered one says it isn't checked", async () => {
  const [full, part, wrong] = await Promise.all([
    mutate("thin.scenario.yaml", { SLICETEST_MIN_SCORE: "50" }),
    mutate("thin.scenario.yaml", { SLICETEST_MIN_SCORE: "50" }, ["-t", "accepted"]),
    runFailingFixture("mutate", { SLICETEST_MUTATE: "1", SLICETEST_MIN_SCORE: "half", MUTATE_FILES: "thin.scenario.yaml" }),
  ]);
  expect(full.exitCode).toBe(1);
  expect(full.output).toContain("slicetest: the scenarios notice 7% of the bugs tried, below --min-score 50");
  expect(part.exitCode).toBe(0);
  expect(part.output).toContain("(partial run: only scenarios matching /accepted/; scenarios left out may notice more, and --min-score is checked on full runs)");
  expect(wrong).toContain("takes a whole percentage from 0 to 100");
}, 60_000);
