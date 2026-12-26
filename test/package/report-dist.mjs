// `slicetest --report <dir>` against dist/: the page appears where the flag says, relative to where the command runs.
import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "../..");
const cli = path.join(root, "dist/cli.js");
const cwd = await mkdtemp(path.join(os.tmpdir(), "slicetest-report-dist-"));
try {
  const outputDir = "out report";
  const run = spawnSync(process.execPath, [cli, "--config", path.join(root, "examples/slicetest.config.yaml"), "--report", outputDir], { cwd, encoding: "utf8", timeout: 170_000 });
  if (run.status !== 0) throw new Error(`exit code ${run.status}:\n${run.stdout.slice(-1500)}\n${run.stderr.slice(-1500)}`);
  const html = await readFile(path.join(cwd, outputDir, "index.html"), "utf8");
  const problems = [];
  if (!html.includes("<title>slicetest report: all passed</title>")) problems.push("the page doesn't say that every scenario passed");
  if (!/<div class="stat"><b>\d+<\/b><br>scenarios/.test(html) || /<b>0<\/b><br>scenarios/.test(html)) problems.push("the page lists no scenarios");
  if (!html.includes("POST /polls")) problems.push("the page holds none of the requests the example makes");
  if (!/slicetest: report of \d+ scenarios written to .*index\.html/.test(run.stdout)) problems.push("the run doesn't say where the report is");
  if (problems.length) throw new Error(`--report: ${problems.join("; ")}`);
  const trace = JSON.parse(await readFile(path.join(cwd, outputDir, "trace.json"), "utf8"));
  if (trace.schemaVersion !== 1 || !trace.scenarios.some((s) => s.steps?.some((step) => step.line > 0))) {
    throw new Error("the versioned trace is missing recorded YAML steps");
  }
  const external = path.join(root, "test/fixtures/redact/slicetest.config.yaml");
  const failed = spawnSync(process.execPath, [cli, "--config", external, "--trace", "retain-on-failure"], { cwd, encoding: "utf8", timeout: 120_000 });
  if (failed.status !== 1 || !failed.stdout.includes("report of 1 scenario")) throw new Error(`the failure trace was not retained:\n${failed.stdout}\n${failed.stderr}`);
  const retained = path.join(cwd, "slicetest-report", "index.html");
  await access(retained);
  if (process.platform === "win32") {
    const opened = spawnSync(process.execPath, [cli, "show-report", outputDir], { cwd, encoding: "utf8", timeout: 30_000 });
    if (opened.status !== 0 || !opened.stdout.includes(path.join(cwd, outputDir, "index.html"))) throw new Error(`show-report could not open a Windows path with spaces: ${opened.stderr}`);
  }
  const ci = spawnSync(process.execPath, [cli, "--config", external, "--code-quality", "ci/quality.json", "--reporter", "junit", "--output-file", "ci/junit.xml"], { cwd, encoding: "utf8", timeout: 120_000 });
  const [issue] = JSON.parse(await readFile(path.join(cwd, "ci/quality.json"), "utf8"));
  if (ci.status !== 1 || !issue?.location.path.endsWith(".scenario.yaml") || !(issue.location.lines.begin > 1)) throw new Error(`--code-quality doesn't point at the failed step: ${JSON.stringify(issue)}\n${ci.stderr}`);
  if (!/<testcase [^>]*file="[^"]+\.scenario\.yaml"/.test(await readFile(path.join(cwd, "ci/junit.xml"), "utf8"))) throw new Error("--reporter junit doesn't name the scenario's file");
  const missing = spawnSync(process.execPath, [cli, "show-report", "missing"], { cwd, encoding: "utf8" });
  if (missing.status !== 1 || !missing.stderr.includes("no report at")) throw new Error("show-report did not explain the missing file");
  console.log("--report: the page is written next to where the command ran, and lists the example's scenarios");
} finally {
  await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
