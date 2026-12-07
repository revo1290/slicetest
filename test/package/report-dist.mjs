// `slicetest --report <dir>` against dist/: the page appears where the flag says, relative to where the command runs.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "../..");
const cli = path.join(root, "dist/cli.js");
const cwd = await mkdtemp(path.join(os.tmpdir(), "slicetest-report-dist-"));
try {
  const run = spawnSync(process.execPath, [cli, "--config", path.join(root, "examples/slicetest.config.yaml"), "--report", "out"], { cwd, encoding: "utf8", timeout: 170_000 });
  if (run.status !== 0) throw new Error(`exit code ${run.status}:\n${run.stdout.slice(-1500)}\n${run.stderr.slice(-1500)}`);
  const html = await readFile(path.join(cwd, "out", "index.html"), "utf8");
  const problems = [];
  if (!html.includes("<title>slicetest report: all passed</title>")) problems.push("the page doesn't say that every scenario passed");
  if (!/<div class="stat"><b>\d+<\/b><br>scenarios/.test(html) || /<b>0<\/b><br>scenarios/.test(html)) problems.push("the page lists no scenarios");
  if (!html.includes("POST /polls")) problems.push("the page holds none of the requests the example makes");
  if (!/slicetest: report of \d+ scenarios written to .*index\.html/.test(run.stdout)) problems.push("the run doesn't say where the report is");
  if (problems.length) throw new Error(`--report: ${problems.join("; ")}`);
  console.log("--report: the page is written next to where the command ran, and lists the example's scenarios");
} finally {
  await rm(cwd, { recursive: true, force: true });
}
