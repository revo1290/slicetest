// The same check as an HTTP scenario and as a browser scenario: wall-clock time of a run, of a file's first
// scenario (which starts the browser) and of the others. Writes results/<date>-measure.json. See README.md.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const repo = path.resolve(here, "../..");
const RUNS = Number(process.env.RUNS ?? 5);
const SCENARIOS = Number(process.env.SCENARIOS ?? 10);
const KINDS = (process.env.KINDS ?? "api,browser").split(",");

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const range = (xs) => ({ median: Math.round(median(xs)), min: Math.round(Math.min(...xs)), max: Math.round(Math.max(...xs)), n: xs.length });

function run(kind) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "slicetest-measure-"));
  const out = path.join(dir, "result.json");
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [path.join(repo, "node_modules/vitest/vitest.mjs"), "run", "--config", path.join(here, "vitest.config.ts"), "--reporter", "json", "--outputFile", out], {
    cwd: repo,
    env: { ...process.env, MEASURE_FILES: kind, MEASURE_SCENARIOS: String(SCENARIOS) },
    encoding: "utf8",
  });
  const wall = performance.now() - t0;
  if (res.status !== 0) throw new Error(`${kind} run failed:\n${res.stdout}\n${res.stderr}`);
  const tests = JSON.parse(readFileSync(out, "utf8")).testResults.flatMap((f) => f.assertionResults);
  rmSync(dir, { recursive: true, force: true });
  if (tests.length !== SCENARIOS || tests.some((t) => t.status !== "passed")) throw new Error(`${kind}: expected ${SCENARIOS} passed scenarios`);
  return { wall, first: tests[0].duration, rest: tests.slice(1).map((t) => t.duration) };
}

const results = {};
// Untimed, so the first timed run doesn't pay for Vite's transform cache or a cold disk.
for (const kind of KINDS) run(kind);
for (let i = 0; i < RUNS; i++) {
  for (const kind of KINDS) {
    const r = run(kind);
    (results[kind] ??= { wall: [], first: [], rest: [] }).wall.push(r.wall);
    results[kind].first.push(r.first);
    results[kind].rest.push(...r.rest);
  }
}

const summary = Object.fromEntries(Object.entries(results).map(([kind, r]) => [kind, { run: range(r.wall), firstScenario: range(r.first), otherScenarios: range(r.rest) }]));
const playwright = JSON.parse(readFileSync(path.join(repo, "node_modules/playwright/package.json"), "utf8")).version;
const doc = {
  date: new Date().toISOString(),
  machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memoryGiB: Math.round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.release()} ${os.arch()}`, loadavg: os.loadavg() },
  versions: { node: process.versions.node, playwright },
  runs: RUNS,
  scenariosPerFile: SCENARIOS,
  summary,
  raw: results,
};
mkdirSync(path.join(here, "results"), { recursive: true });
const file = path.join(here, "results", `${doc.date.slice(0, 10)}-measure.json`);
writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
console.log(`wrote ${path.relative(repo, file)}`);
