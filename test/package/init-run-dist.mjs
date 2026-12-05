// `slicetest init --run` and `--failed` end to end, against dist/: a project init detects as SQLite,
// so no container is needed, taken from nothing to a first run, and a failing run rerun on its own.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const cli = path.join(import.meta.dirname, "../..", "dist/cli.js");

function slicetest(dir, args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd: dir, env: { ...process.env, ...env, FORCE_COLOR: "0", NO_COLOR: "1" }, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, output: `${stdout}\n${stderr}` });
    });
  });
}

function expect(ok, what, output) {
  if (!ok) throw new Error(`${what}\n--- output ---\n${output}`);
}

async function project(app) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-init-run-"));
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "p", private: true, scripts: { start: "node app.mjs" }, dependencies: { "better-sqlite3": "*" } }));
  await writeFile(path.join(dir, "app.mjs"), app);
  return dir;
}

const serving = `import http from "node:http";
http.createServer((req, res) => res.writeHead(req.url === "/" || process.env.FIXED ? 200 : 500).end("ok")).listen(Number(process.env.PORT));
`;

const dirs = [];
try {
  // From nothing to a passing first run in one command.
  const ok = await project(serving);
  dirs.push(ok);
  let r = await slicetest(ok, ["init", "--run"]);
  expect(r.code === 0, `init --run should pass, exited ${r.code}`, r.output);
  for (const text of ["Created slicetest.config.yaml", "Checking what a run needs", "Ready to run", "Running the scenarios", "1 passed"]) expect(r.output.includes(text), `init --run: missing "${text}"`, r.output);

  // A failing scenario, then only that one again.
  await writeFile(path.join(ok, "scenarios/more.scenario.yaml"), "scenarios:\n  - name: health\n    steps:\n      - request: GET /health\n        expect: { status: 200 }\n");
  r = await slicetest(ok, []);
  expect(r.code === 1, `the run with a failing scenario should fail, exited ${r.code}`, r.output);
  expect(r.output.includes("1 scenario(s) failed. Run only those again with: npx slicetest --failed"), "no --failed hint", r.output);
  r = await slicetest(ok, ["--failed"], { FIXED: "1" });
  expect(r.code === 0 && r.output.includes("running the 1 scenario(s) that failed last time") && /Test Files\s+1 passed \(1\)\s+Tests\s+1 passed \(1\)/.test(r.output), "--failed should run only the failed scenario", r.output);
  r = await slicetest(ok, ["--failed"]);
  expect(r.code === 0 && r.output.includes("no scenario failed in the last run"), "--failed after a green run runs nothing", r.output);

  // The app doesn't come up: the config stays, and the run says where to look.
  const broken = await project(`console.error("cannot start: missing SECRET_KEY"); process.exit(3);\n`);
  dirs.push(broken);
  r = await slicetest(broken, ["init", "--run"]);
  expect(r.code === 1, `init --run with a crashing app should fail, exited ${r.code}`, r.output);
  for (const text of ["Created slicetest.config.yaml", "missing SECRET_KEY", "The config is written, but the first run failed"]) expect(r.output.includes(text), `init --run (broken): missing "${text}"`, r.output);

  r = await slicetest(ok, ["--run"]);
  expect(r.code === 1 && r.output.includes("--run goes with init"), "--run without init is refused", r.output);
  console.log("init --run and --failed: ok");
} finally {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
}
