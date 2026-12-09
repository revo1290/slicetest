// What a script or CI job can rely on from `slicetest`, against dist/: the exit code and the
// stream the message goes to, for invocations that need neither a database nor an app.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "../..");
const cli = path.join(root, "dist/cli.js");
const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
// An empty folder: no config for the CLI to find.
const cwd = await mkdtemp(path.join(os.tmpdir(), "slicetest-cli-exit-"));

const cases = [
  { args: ["--version"], status: 0, stdout: `${version}\n` },
  { args: ["-v"], status: 0, stdout: `${version}\n` },
  { args: ["--help"], status: 0, stdout: "Usage: slicetest" },
  { args: ["--bogus"], status: 1, stderr: "unknown option --bogus (see npx slicetest --help)" },
  { args: ["--confg", "x.yaml"], status: 1, stderr: "did you mean --config?" },
  { args: ["--config"], status: 1, stderr: "see npx slicetest --help" },
  { args: ["--run"], status: 1, stderr: "--run goes with init" },
  { args: ["--failed"], status: 1, stderr: 'no config found. Run "npx slicetest init" to create slicetest.config.yaml' },
  { args: ["gen"], status: 1, stderr: "no OpenAPI spec. Pass --spec" },
  { args: ["import"], status: 1, stderr: "which HAR file?" },
  { args: ["mcp", "--sql", "nope"], status: 1, stderr: "--sql takes off, read, write" },
  { args: ["record"], status: 1, stderr: "no config found" },
];

// What `--help` documents is what scripts call: a subcommand, a `session` command or a flag that goes missing breaks them.
const SUBCOMMANDS = ["doctor", "gen", "import", "init", "list", "mcp", "record", "session", "show-report"];
const SESSION_COMMANDS = ["db", "make", "request", "reset", "save", "start", "status", "stop", "stub"];
const SESSION_FLAGS = ["--auth", "--body", "--claims", "--config", "--count", "--force", "--form", "--format", "--header", "--json", "--limit", "--out", "--sql", "--status", "--times", "--where"];

const failures = [];
const help = (args) => spawnSync(process.execPath, [cli, ...args, "--help"], { cwd, encoding: "utf8", timeout: 60_000 });
const missing = (kind, wanted, found) => {
  const lost = wanted.filter((w) => !found.includes(w));
  const extra = found.filter((f) => !wanted.includes(f));
  if (lost.length) failures.push(`${kind} no longer documented: ${lost.join(", ")} (removing one breaks scripts: docs/stability.md)`);
  if (extra.length) failures.push(`${kind} added: ${extra.join(", ")}. List them in test/package/cli-exit-dist.mjs, with a CHANGELOG line.`);
};
{
  const usage = help([]).stdout.split("Runs *.scenario.yaml")[0] ?? "";
  missing("subcommands", SUBCOMMANDS, [...new Set([...usage.matchAll(/^\s+slicetest ([\w-]+)/gm)].map((m) => m[1]))].sort());
  const session = help(["session"]).stdout;
  missing("session commands", SESSION_COMMANDS, [...new Set([...session.split("Options:")[0].matchAll(/^ {2}(\w+)\b/gm)].map((m) => m[1]))].sort());
  missing("session flags", SESSION_FLAGS, [...new Set([...session.matchAll(/--([a-z]+)/g)].map((m) => `--${m[1]}`))].filter((f) => f !== "--help").sort());
  // Documented is not the same as dispatched: each command must be one the CLI acts on, not "unknown command".
  for (const command of SESSION_COMMANDS) {
    const run = spawnSync(process.execPath, [cli, "session", command], { cwd, encoding: "utf8", timeout: 60_000 });
    if (/unknown command/.test(run.stderr)) failures.push(`slicetest session ${command} is documented but not dispatched`);
  }
}
try {
  for (const { args, status, stdout, stderr } of cases) {
    const run = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 60_000 });
    const problems = [];
    if (run.status !== status) problems.push(`exit code ${run.status}, wanted ${status}`);
    if (stdout !== undefined && !(stdout.endsWith("\n") ? run.stdout === stdout : run.stdout.startsWith(stdout))) problems.push(`stdout ${JSON.stringify(run.stdout.slice(0, 120))}, wanted ${JSON.stringify(stdout)}`);
    if (stderr !== undefined && !run.stderr.includes(stderr)) problems.push(`stderr ${JSON.stringify(run.stderr.slice(0, 200))} lacks ${JSON.stringify(stderr)}`);
    // A failure says why on stderr and writes nothing a pipe would take for a result.
    if (status !== 0 && run.stdout !== "") problems.push(`stdout is not empty: ${JSON.stringify(run.stdout.slice(0, 120))}`);
    if (problems.length) failures.push(`slicetest ${args.join(" ")}: ${problems.join("; ")}`);
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}
if (failures.length) throw new Error(`cli exit codes:\n${failures.join("\n")}`);
console.log(`cli exit codes: ${cases.length} invocations behave as documented`);
