// How long one check of a change takes: a run of one scenario each time, against a request to a running
// `slicetest session`, for the Node, Python and Spring example apps, with the database in a container and
// on PostgreSQL installed on the machine. Writes the raw times and the setup to results/<date>-measure.json.
//
//   npm run build && node examples/agent-loop/measure.mjs
//   STACKS=node,python SERVERS=local RUNS=5 STARTS=3 REQUESTS=20 EDITS=3 node examples/agent-loop/measure.mjs
import { execFile, spawnSync } from "node:child_process";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const repo = path.join(import.meta.dirname, "../..");
const examples = path.join(repo, "examples");
const cli = path.join(repo, "dist/cli.js");
const env = (name, fallback) => process.env[name] ?? fallback;
const STACKS = env("STACKS", "node,python,spring").split(",");
const SERVERS = env("SERVERS", "container,local").split(",");
const [RUNS, STARTS, REQUESTS, EDITS] = ["RUNS", "STARTS", "REQUESTS", "EDITS"].map((k, i) => Number(env(k, [5, 3, 20, 3][i])));

const stacks = {
  node: { config: "slicetest.config.yaml", source: "node-api/server.mjs" },
  python: { config: "slicetest.python.config.yaml", source: "python-api/server.py" },
  spring: { config: "slicetest.spring.config.yaml", source: "spring-boot-api/src/main/java/example/polls/PollsController.java" },
};
// The scenario a run checks each time: the same request the session sends.
const SCENARIO = "投票を作るとDBに保存され、Slackに通知される（YAML）";
const POLL = JSON.stringify({ title: "Dogs or cats?", a: "Dogs", b: "Cats" });

async function timed(args, server) {
  const started = performance.now();
  const { stdout } = await exec(process.execPath, [cli, ...args], {
    cwd: examples,
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
    // CI unset: reuse is on, as on a developer's or an agent's machine.
    env: { ...process.env, SLICETEST_DB_SERVER: server, CI: "", FORCE_COLOR: "0" },
  }).catch((e) => {
    throw new Error(`slicetest ${args.join(" ")} failed (${server}):\n${e.stdout}\n${e.stderr}`);
  });
  return { ms: Math.round(performance.now() - started), stdout };
}

/** The first line a tool prints about its version (java prints it on stderr). */
function version(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) return undefined;
  return `${r.stdout}${r.stderr}`.trim().split("\n").filter((l) => l && !/Picked up/.test(l))[0];
}

const results = [];
for (const name of STACKS) {
  const stack = stacks[name];
  if (!stack) throw new Error(`unknown stack ${name} (node, python, spring)`);
  const config = ["--config", stack.config];
  for (const server of SERVERS) {
    const row = { stack: name, server, run: [], start: [], request: [], requestServerMs: [], editRequest: [] };
    console.log(`${name} / ${server}`);
    // Once untimed: the template database (and, for Spring, the jar) as they are after a first run.
    await timed([...config, "scenarios/polls.scenario.yaml", "-t", SCENARIO], server);
    for (let i = 0; i < RUNS; i++) row.run.push((await timed([...config, "scenarios/polls.scenario.yaml", "-t", SCENARIO], server)).ms);
    for (let i = 0; i < STARTS; i++) {
      row.start.push((await timed(["session", "start", ...config], server)).ms);
      const last = i === STARTS - 1;
      if (last) {
        await timed(["session", "stub", "slack", "POST", "/hook", "--status", "200", "--body", "ok", ...config], server);
        for (let r = 0; r < REQUESTS; r++) {
          const { ms, stdout } = await timed(["session", "request", "POST", "/polls", "--json", POLL, "--format", "json", ...config], server);
          const report = JSON.parse(stdout);
          if (report.response?.status !== 201) throw new Error(`${name}: POST /polls answered ${report.response?.status ?? report.error}`);
          row.request.push(ms);
          row.requestServerMs.push(report.response.durationMs);
        }
        for (let e = 0; e < EDITS; e++) {
          // A new modification time, as an editor's save gives: the next request rebuilds (Spring) and restarts.
          const now = new Date();
          await utimes(path.join(examples, stack.source), now, now);
          const { ms, stdout } = await timed(["session", "request", "GET", "/health", "--format", "json", ...config], server);
          if (!JSON.parse(stdout).notes.some((n) => n.includes("changed"))) throw new Error(`${name}: the edit didn't restart the app`);
          row.editRequest.push(ms);
        }
      }
      await timed(["session", "stop", ...config], server);
    }
    results.push(row);
  }
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : undefined;
};
const setup = {
  date: new Date().toISOString(),
  machine: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, memoryGiB: Math.round(os.totalmem() / 2 ** 30), os: `${os.type()} ${os.release()} (${os.arch()})`, loadAverage: os.loadavg() },
  versions: {
    slicetest: JSON.parse(await readFile(path.join(repo, "package.json"), "utf8")).version,
    commit: version("git", ["-C", repo, "rev-parse", "--short", "HEAD"]),
    uncommittedChanges: spawnSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }).stdout.trim().length > 0,
    node: process.version,
    docker: version("docker", ["version", "--format", "{{.Server.Version}}"]),
    postgresLocal: version("postgres", ["--version"]) ?? version("/usr/lib/postgresql/16/bin/postgres", ["--version"]),
    python: version(path.join(examples, "python-api/.venv/bin/python"), ["--version"]),
    java: version("java", ["-version"]),
    maven: version("mvn", ["-v"]),
  },
  counts: { RUNS, STARTS, REQUESTS, EDITS },
  scenario: SCENARIO,
};
const date = setup.date.slice(0, 10);
const out = path.join(import.meta.dirname, "results", `${date}-measure.json`);
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify({ setup, results }, null, 2)}\n`);

console.log("\nmedian ms (min–max)");
console.log(`${"stack / server".padEnd(22)}${"run of 1 scenario".padEnd(22)}${"session start".padEnd(22)}${"session request".padEnd(22)}edit + request`);
const cell = (xs) => (xs.length ? `${median(xs)} (${Math.min(...xs)}–${Math.max(...xs)})` : "-");
for (const r of results) console.log(`${`${r.stack} / ${r.server}`.padEnd(22)}${cell(r.run).padEnd(22)}${cell(r.start).padEnd(22)}${cell(r.request).padEnd(22)}${cell(r.editRequest)}`);
console.log(`\nwrote ${path.relative(process.cwd(), out)}`);
