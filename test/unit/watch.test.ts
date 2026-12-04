import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { resolveOptions } from "../../src/config/config.js";
import { appDirs, classifyChange, gitIgnored } from "../../src/runner/watch.js";

const root = path.resolve("/work/project");
const opts = resolveOptions(
  {
    app: { command: "python app.py", cwd: "api" },
    services: { worker: { command: "python worker.py", cwd: "api/worker" }, mailer: { command: "go run .", cwd: "mailer" } },
    db: { migrate: { sql: "api/migrations" } },
  },
  root,
);
const none = { isTest: () => false, isIgnored: () => false };
const at = (p: string) => path.join(root, p);

test("the app's and services' directories are watched, a nested one only once", () => {
  expect(appDirs(opts)).toEqual([at("api"), at("mailer")]);
});

test("a source file of the app or a service reruns every scenario", () => {
  expect(classifyChange(at("api/app.py"), opts, none)).toEqual({ kind: "app" });
  expect(classifyChange(at("api/worker/jobs.py"), opts, none)).toEqual({ kind: "app" });
  expect(classifyChange(at("mailer/templates/welcome.html"), opts, none)).toEqual({ kind: "app" });
});

test("what builds, runs and tools write is left alone, so a rerun doesn't rerun itself", () => {
  for (const f of ["api/__pycache__/app.cpython-312.pyc", "api/log/development.log", "api/tmp/pids/server.pid", "mailer/bin/mailer", "api/node_modules/x/index.js", "api/.venv/lib/a.py", "api/app.db", "api/app.db-wal", "api/.git/index", "api/__snapshots__/a.snap"]) {
    expect(classifyChange(at(f), opts, none), f).toBeUndefined();
  }
});

test("files outside the app, scenarios, test files and ignored files are Vitest's or nobody's", () => {
  expect(classifyChange(at("docs/readme.md"), opts, none)).toBeUndefined();
  expect(classifyChange(at("api/scenarios/polls.scenario.yaml"), opts, none)).toBeUndefined();
  expect(classifyChange(at("api/polls.test.ts"), opts, { ...none, isTest: (f) => f.endsWith(".test.ts") })).toBeUndefined();
  expect(classifyChange(at("api/secret.env"), opts, { ...none, isIgnored: (f) => f.endsWith(".env") })).toBeUndefined();
  expect(classifyChange(at("api/flows/polls.md"), opts, { ...none, outputs: [at("api/flows")] })).toBeUndefined();
  expect(classifyChange(at("api/reports/junit.xml"), opts, { ...none, outputs: [at("api/reports/junit.xml")] })).toBeUndefined();
});

test("migrations and the config need a new run, and say so", () => {
  expect(classifyChange(at("api/migrations/002_votes.sql"), opts, none)).toEqual({
    kind: "restart",
    reason: "api/migrations/002_votes.sql is a migration; the template database is migrated once per run",
  });
  expect(classifyChange(at("slicetest.config.yaml"), opts, none, [at("slicetest.config.yaml")])).toEqual({ kind: "restart", reason: "slicetest.config.yaml is the slicetest config" });
  expect(classifyChange(at("ci/st.yaml"), opts, none, [at("ci/st.yaml")])).toEqual({ kind: "restart", reason: "ci/st.yaml is the slicetest config" });
});

test("gitIgnored asks git, and outside a repository ignores nothing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-watch-"));
  try {
    const outside = gitIgnored(dir);
    expect(outside(path.join(dir, "a.log"))).toBe(false);

    execFileSync("git", ["init", "-q"], { cwd: dir });
    await writeFile(path.join(dir, ".gitignore"), "storage/\n*.cache\n");
    const ignored = gitIgnored(dir);
    expect(ignored(path.join(dir, "storage", "framework", "views", "a.php"))).toBe(true);
    expect(ignored(path.join(dir, "x.cache"))).toBe(true);
    expect(ignored(path.join(dir, "app.php"))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
