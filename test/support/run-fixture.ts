import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fixtures, repoRoot } from "./paths.js";

const exec = promisify(execFile);
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

async function runVitest(name: string, args: string[], env: Record<string, string> = {}) {
  const config = path.join(fixtures, name, "vitest.config.ts");
  // Use Node directly because npx is npx.cmd on Windows.
  const vitest = path.join(repoRoot, "node_modules/vitest/vitest.mjs");
  try {
    const { stdout, stderr } = await exec(process.execPath, [vitest, "run", "--config", config, ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      timeout: 200_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { exitCode: 0, output: plain(`${stdout}\n${stderr}`) };
  } catch (e) {
    const err = e as { code?: number | string; signal?: NodeJS.Signals | null; killed?: boolean; stdout?: string; stderr?: string };
    // Crash fixtures may terminate Vitest themselves. A timeout from execFile is a harness error.
    if (err.killed || (typeof err.code !== "number" && !err.signal)) throw e;
    return { exitCode: typeof err.code === "number" ? err.code : 1, output: plain(`${err.stdout ?? ""}\n${err.stderr ?? ""}`) };
  }
}

/** Runs a fixture project that is expected to fail and returns its plain-text output. */
export async function runFailingFixture(name: string, env: Record<string, string> = {}) {
  const run = await runVitest(name, ["--reporter", "verbose"], env);
  if (run.exitCode === 0) throw new Error(`fixture "${name}" was expected to fail`);
  return run.output;
}

export interface FixtureRun {
  tests: Map<string, { status: string; message: string }>;
  exitCode: number;
  output: string;
}

export async function runFixture(name: string, opts: { env?: Record<string, string>; args?: string[] } = {}): Promise<FixtureRun> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-fixture-"));
  const outputFile = path.join(dir, "result.json");
  try {
    const run = await runVitest(name, ["--reporter", "json", "--outputFile", outputFile, ...(opts.args ?? [])], opts.env);
    const contents = await readFile(outputFile, "utf8").catch((e: Error) => {
      throw new Error(`fixture "${name}" wrote no result (${e.message}):\n${run.output.slice(-2000)}`, { cause: e });
    });
    const report = JSON.parse(contents) as { testResults: { assertionResults: { title: string; status: string; failureMessages: string[] }[] }[] };
    const tests = new Map<string, { status: string; message: string }>();
    for (const file of report.testResults) {
      for (const t of file.assertionResults) tests.set(t.title, { status: t.status, message: plain(t.failureMessages.join("\n")) });
    }
    return { ...run, tests };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
