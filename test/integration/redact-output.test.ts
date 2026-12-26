import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runFailingFixture } from "../support/run-fixture.js";

let dir = "";
let output = "";
let summary = "";
let diagrams = "";
let report = "";

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-redact-"));
  const summaryFile = path.join(dir, "summary.md");
  output = await runFailingFixture("redact", { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summaryFile, GITHUB_WORKSPACE: path.resolve("."), SLICETEST_DIAGRAMS: path.join(dir, "diagrams"), SLICETEST_REPORT: path.join(dir, "report") });
  summary = await readFile(summaryFile, "utf8");
  for (const f of await readdir(path.join(dir, "diagrams"), { recursive: true })) if (String(f).endsWith(".md")) diagrams += await readFile(path.join(dir, "diagrams", String(f)), "utf8");
  // The page, and the per-scenario files it is built from.
  for (const f of await readdir(path.join(dir, "report"), { recursive: true })) if (/\.(html|json)$/.test(String(f))) report += await readFile(path.join(dir, "report", String(f)), "utf8");
}, 120_000);

afterAll(() => rm(dir, { recursive: true, force: true }));

const leaks = (text: string) => text.split("\n").filter((l) => l.includes("S3CRET"));

test("nothing a failed run prints holds a secret", () => {
  expect(output).toContain("(yaml wrong token, step 2: POST /login)");
  expect(output).toContain("[redacted]");
  expect(leaks(output)).toEqual([]);
});

test("neither the job summary nor the diagrams hold one", () => {
  expect(summary).toContain("failed YAML step");
  expect(diagrams).toContain("sequenceDiagram");
  expect(leaks(summary)).toEqual([]);
  expect(leaks(diagrams)).toEqual([]);
});

test("nor does the HTML report, or the records it is built from", () => {
  expect(report).toContain("slicetest report");
  expect(report).toContain("[redacted]");
  expect(leaks(report)).toEqual([]);
});

test("what failed is still readable: the key, the row, the column and the log line", () => {
  expect(output).toMatch(/header authorization: expected \[redacted\], got \[redacted\]/);
  expect(output).toContain('"access_token":"[redacted]"');
  expect(output).toMatch(/"password_hash":"\[redacted\]"/);
  expect(output).toMatch(/"ssn":"\[redacted\]"/);
  expect(output).toContain("login ann@example.test password=[redacted] token=[redacted]");
  expect(output).toContain("DB_PASSWORD=[redacted]");
  expect(output).toContain('config {"github_token":"[redacted]","privateToken":"[redacted]"}');
  expect(output).toContain("connect postgres://app:[redacted]@db.invalid/app");
  expect(output).toContain("[redacted: actual]");
  expect(output).toContain("[redacted: expected]");
});

test("scenarios compare the real values", () => {
  expect(output).toMatch(/[✓√] .*the real values are compared, and the trace hides them/);
});
