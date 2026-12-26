import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Output for CI systems. On GitHub Actions Vitest already annotates failing TypeScript
 * tests; YAML scenarios fail inside slicetest's runtime, so their annotations point at
 * the `.scenario.yaml` line here instead. The OpenAPI coverage table also goes to the
 * job summary. Vitest annotates nothing on Azure Pipelines and GitLab, so both kinds are
 * reported there: as logging commands, and as a Code Quality report.
 */

export const onGitHub = (env = process.env) => env.GITHUB_ACTIONS === "true";

export const onAzure = (env = process.env) => /^true$/i.test(env.TF_BUILD ?? "");

/** A scenario, or a file, that failed: what the reports for Azure Pipelines and GitLab are made of. */
export interface RunFailure {
  /** Absolute path of the scenario file. */
  file: string;
  line: number;
  scenario: string;
  message: string;
}

export interface YamlFailure {
  /** Absolute path of the scenario file. */
  file: string;
  line: number;
  scenario: string;
  step: string;
  message: string;
}

/** `::error file=…,line=…,title=…::message`, escaped as the runner expects. */
export function annotation(level: "error" | "warning", message: string, props: { file?: string; line?: number; title?: string } = {}) {
  const prop = (v: string) => v.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/:/g, "%3A").replace(/,/g, "%2C");
  const data = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  const list = Object.entries(props)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${prop(String(v))}`)
    .join(",");
  return `::${level}${list ? ` ${list}` : ""}::${data}`;
}

/**
 * `##vso[task.logissue type=…;sourcepath=…;linenumber=…]message`, escaped as the agent expects. A title isn't one of its
 * properties. `%` stays: the agent decodes its escape for it (`%AZP25`) only when told to, and would show it as it is.
 */
export function azureIssue(level: "error" | "warning", message: string, props: { file?: string; line?: number; title?: string } = {}) {
  const data = (v: string) => v.replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  const prop = (v: string) => data(v).replace(/]/g, "%5D").replace(/;/g, "%3B");
  const list = [`type=${level}`, ...(props.file ? [`sourcepath=${prop(props.file)}`] : []), ...(props.line ? [`linenumber=${props.line}`] : [])];
  return `##vso[task.logissue ${list.join(";")}]${data(props.title ? `${props.title}: ${message}` : message)}`;
}

/** Prints the message where the CI system shows it next to the file; nothing elsewhere. */
export function annotate(level: "error" | "warning", message: string, props: { file?: string; line?: number; title?: string }) {
  const format = onGitHub() ? annotation : onAzure() ? azureIssue : undefined;
  if (format) console.log(format(level, message, props));
}

/** GitLab's Code Quality report (also read by other tools that take Code Climate's format). */
export function codeQuality(failures: RunFailure[], env = process.env) {
  const seen = new Map<string, number>();
  return failures.map((f) => {
    const file = repoPath(f.file, env);
    const key = `${file}\0${f.scenario}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    return {
      description: `${f.scenario}: ${f.message}`.replace(/\s+/g, " ").trim().slice(0, 1000),
      check_name: "slicetest",
      // Not the line or the message: GitLab compares fingerprints between branches, and a moved step isn't a new failure.
      fingerprint: createHash("sha256").update(`${key}\0${nth}`).digest("hex"),
      severity: "major",
      location: { path: file, lines: { begin: f.line } },
    };
  });
}

/** An empty list for a run with no failure: without the file, GitLab can't tell what a branch fixed. */
export async function writeCodeQuality(file: string, failures: RunFailure[]) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(codeQuality(failures), null, 2)}\n`);
}

/** Paths in annotations are relative to the repository checkout. */
export function repoPath(file: string, env = process.env) {
  return path.relative(env.GITHUB_WORKSPACE || env.BUILD_SOURCESDIRECTORY || env.CI_PROJECT_DIR || process.cwd(), file).replace(/\\/g, "/");
}

const writes = new Set<Promise<void>>();

/**
 * Called in a worker: one JSON line per failed YAML step, printed by the main process at the end.
 * Not awaited by the step: on a loaded Windows runner the append took up to 781 ms, and the step's
 * error then came after the scenario's timeout.
 */
export function recordYamlFailure(dir: string, failure: YamlFailure): void {
  const write = appendFile(path.join(dir, `${process.pid}.jsonl`), `${JSON.stringify(failure)}\n`)
    .catch(() => {})
    .finally(() => writes.delete(write));
  writes.add(write);
}

/** Before the file's runtime goes away, so the main process finds every failure. */
export async function flushYamlFailures() {
  await Promise.all(writes);
}

export async function yamlFailures(dir: string): Promise<YamlFailure[]> {
  const out: YamlFailure[] = [];
  for (const f of await readdir(dir).catch(() => [])) {
    for (const line of (await readFile(path.join(dir, f), "utf8")).split("\n")) if (line) out.push(JSON.parse(line) as YamlFailure);
  }
  return out;
}

export function failureAnnotations(failures: YamlFailure[], env = process.env) {
  return failures.map((f) => annotation("error", f.message, { file: repoPath(f.file, env), line: f.line, title: `${f.scenario}: ${f.step}` }));
}

const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");

export function failureSummary(failures: YamlFailure[], env = process.env) {
  if (failures.length === 0) return "";
  return [
    `### slicetest: ${failures.length} failed YAML step(s)`,
    "",
    "| Where | Scenario | Step | Error |",
    "|---|---|---|---|",
    ...failures.map((f) => `| \`${repoPath(f.file, env)}:${f.line}\` | ${cell(f.scenario)} | ${cell(f.step)} | ${cell(f.message.split("\n")[0]!.slice(0, 300))} |`),
    "",
  ].join("\n");
}

export function scenarioSummary(failures: RunFailure[], env = process.env) {
  if (failures.length === 0) return "";
  return [
    `### slicetest: ${failures.length} failed scenario(s)`,
    "",
    "| Where | Scenario | Error |",
    "|---|---|---|",
    ...failures.map((f) => `| \`${repoPath(f.file, env)}:${f.line}\` | ${cell(f.scenario)} | ${cell(f.message.split("\n")[0]!.slice(0, 300))} |`),
    "",
  ].join("\n");
}

const azureSummary: string[] = [];

/** Azure Pipelines attaches a finished file, so the parts are kept until the run ends. The agent empties its directory. */
export async function uploadAzureSummary(env = process.env) {
  const parts = azureSummary.splice(0);
  if (!parts.length) return;
  const dir = env.AGENT_TEMPDIRECTORY || (await mkdtemp(path.join(os.tmpdir(), "slicetest-summary-")));
  const file = path.join(dir, `slicetest-${process.pid}-${Date.now()}.md`);
  await writeFile(file, parts.join("\n"));
  console.log(`##vso[task.uploadsummary]${file}`);
}

export async function appendSummary(markdown: string, env = process.env) {
  if (!markdown) return;
  if (onAzure(env)) azureSummary.push(markdown);
  if (!env.GITHUB_STEP_SUMMARY) return;
  await appendFile(env.GITHUB_STEP_SUMMARY, `${markdown}\n`).catch(() => {});
}
