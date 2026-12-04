import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { alive, describeLeft } from "../support/processes.js";
import { repoRoot } from "../support/paths.js";

const repo = repoRoot;
const plugin = path.join(repo, "src/vitest.ts").replace(/\\/g, "/");

// The app serves what its build wrote; the build reads src.txt and fails on "broken".
const BUILD = `import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
const v = readFileSync("src.txt", "utf8").trim();
if (v === "broken") { console.error("syntax error in src.txt"); process.exit(1); }
mkdirSync("build", { recursive: true });
const n = existsSync("build/count") ? Number(readFileSync("build/count", "utf8")) : 0;
writeFileSync("build/count", String(n + 1));
writeFileSync("build/version.json", JSON.stringify({ v }));
`;
const APP = `import http from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
const version = readFileSync("build/version.json");
appendFileSync(PIDS, process.pid + "\\n");
http.createServer((req, res) => {
  appendFileSync("app.log", req.url + "\\n");
  res.writeHead(200, { "content-type": "application/json" }).end(version);
}).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("ready"));
`;
const SCENARIO = `scenarios:
  - name: the app serves version 2
    steps:
      - request: GET /v
        expect: { status: 200, json: { v: "2" } }
`;
const REPORTER = `import { appendFileSync } from "node:fs";
export default class {
  onTestRunEnd(modules) {
    const tests = modules.flatMap((m) => [...m.children.allTests()].map((t) => ({ state: t.result().state, errors: (t.result().errors ?? []).map((e) => e.message) })));
    const errors = modules.flatMap((m) => (m.errors?.() ?? []).map((e) => e.message));
    appendFileSync(${JSON.stringify("RUNS")}, JSON.stringify({ tests, errors }) + "\\n");
  }
}
`;

interface Run {
  tests: { state: string; errors: string[] }[];
  errors: string[];
}

type Layout = "file" | "worker" | "projects";

async function project(layout: Layout) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-watch-run-"));
  // Outside the project: a file the reporter writes there would be a change to the app.
  const runs = path.join(await mkdtemp(path.join(os.tmpdir(), "slicetest-watch-runs-")), "runs.jsonl");
  await writeFile(path.join(dir, "build.mjs"), BUILD);
  const pids = path.join(path.dirname(runs), "pids");
  await writeFile(path.join(dir, "app.mjs"), APP.replace("PIDS", JSON.stringify(pids)));
  await writeFile(path.join(dir, "src.txt"), "1\n");
  await writeFile(path.join(dir, "v.scenario.yaml"), SCENARIO);
  await writeFile(path.join(dir, "reporter.mjs"), REPORTER.replace(JSON.stringify("RUNS"), JSON.stringify(runs)));
  await writeFile(
    path.join(dir, "vitest.config.mjs"),
    `import { slicetest } from ${JSON.stringify(plugin)};
const st = slicetest({ app: { command: "node app.mjs", build: "node build.mjs", ready: { log: "ready" }, scope: ${JSON.stringify(layout === "worker" ? "worker" : "file")} }, db: false });
const include = ["*.scenario.yaml"];
export default ${
      layout === "projects"
        ? `{ root: import.meta.dirname, test: { reporters: ["./reporter.mjs"], projects: [{ root: import.meta.dirname, plugins: [st], test: { name: "api", include } }] } }`
        : `{ root: import.meta.dirname, plugins: [st], test: { include, reporters: ["./reporter.mjs"] } }`
    };
`,
  );
  return { dir, runs, pids };
}

async function readRuns(file: string): Promise<Run[]> {
  if (!existsSync(file)) return [];
  return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Run);
}

async function startedApps(file: string) {
  return (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
}

async function waitForRun(file: string, n: number, output: () => string): Promise<Run> {
  for (let i = 0; i < 600; i++) {
    const runs = await readRuns(file);
    if (runs.length >= n) return runs[n - 1]!;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`run ${n} never ended; output:\n${output().slice(-3000)}`);
}

describe.each(["file", "worker", "projects"] as const)("--watch, %s", (layout) => {
  test("a change to the app's source rebuilds it, restarts it and reruns the scenarios", async () => {
    const { dir, runs, pids } = await project(layout);
    const vitest = path.join(repo, "node_modules/vitest/vitest.mjs");
    const child = spawn(process.execPath, [vitest, "--config", path.join(dir, "vitest.config.mjs"), "--watch"], { cwd: repo, env: { ...process.env, CI: "" } });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const count = async () => Number(await readFile(path.join(dir, "build/count"), "utf8"));
    try {
      const first = await waitForRun(runs, 1, () => output);
      expect(first.tests.map((t) => t.state)).toEqual(["failed"]);
      expect(await startedApps(pids), JSON.stringify(first)).toHaveLength(1);
      expect(await count()).toBe(1);

      await writeFile(path.join(dir, "src.txt"), "2\n");
      const second = await waitForRun(runs, 2, () => output);
      expect(second.tests.map((t) => t.state), JSON.stringify(second)).toEqual(["passed"]);
      expect(await count()).toBe(2);

      // The app wrote app.log and the build wrote build/: neither is a change to rerun for.
      await new Promise((r) => setTimeout(r, 1500));
      expect(await readRuns(runs), output).toHaveLength(2);

      await writeFile(path.join(dir, "src.txt"), "broken\n");
      const third = await waitForRun(runs, 3, () => output);
      expect(JSON.stringify(third)).toContain("app build failed: node build.mjs");
      expect(JSON.stringify(third)).toContain("syntax error in src.txt");
      expect(await count()).toBe(2);

      await writeFile(path.join(dir, "src.txt"), "2\n");
      const fourth = await waitForRun(runs, 4, () => output);
      expect(fourth.tests.map((t) => t.state), JSON.stringify(fourth)).toEqual(["passed"]);
      expect(output).toContain("slicetest: src.txt changed; rebuilding and rerunning");

      // Each run ends its workers; on Windows that runs no handler of theirs, and their apps piled up run after run.
      const started = await startedApps(pids);
      expect(started).toHaveLength(3);
      const earlier = started.slice(0, -1);
      for (let i = 0; i < 150 && earlier.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
      const left = earlier.filter(alive);
      expect(left, `apps of earlier runs still running:\n${left.length ? describeLeft(left) : ""}`).toEqual([]);
    } finally {
      const exited = new Promise((r) => child.once("exit", r));
      // On Windows kill() ends Vitest alone; the app of a worker would keep its cwd, the project, open.
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill();
      await exited;
      // Left only when the check above failed; they would keep the project open.
      for (const pid of await startedApps(pids)) if (alive(pid)) process.kill(pid);
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
      await rm(path.dirname(runs), { recursive: true, force: true });
    }
  }, 120_000);
});
