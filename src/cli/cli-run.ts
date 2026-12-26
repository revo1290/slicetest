import { readFile } from "node:fs/promises";
import path from "node:path";
import { failedRun } from "../runner/last-failed.js";
import { parseArgs } from "node:util";
import { editDistance } from "../util/edit-distance.js";

export interface RunFlags {
  update?: boolean;
  reporter?: string[];
  "output-file"?: string;
  shard?: string;
  retry?: string;
  shuffle?: boolean;
  seed?: string;
  bail?: string;
  repeats?: string;
  timeout?: string;
}

/** GitLab takes a failed test's file from an attribute Vitest writes only when asked. */
const reporter = (name: string): string | ["junit", { addFileAttribute: true }] => (name === "junit" ? ["junit", { addFileAttribute: true }] : name);

/** Vitest options for the run flags of `npx slicetest`; paths are taken from where the command runs, like `--diagrams`. */
export function runOptions(flags: RunFlags, cwd = process.cwd()) {
  if (flags.shard !== undefined) {
    const m = /^(\d+)\/(\d+)$/.exec(flags.shard);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) throw new Error(`slicetest: --shard takes <index>/<count> with 1 ≤ index ≤ count, e.g. --shard 1/3, got "${flags.shard}"`);
  }
  if (flags.retry !== undefined && !/^\d+$/.test(flags.retry)) throw new Error(`slicetest: --retry takes a whole number of retries, e.g. --retry 2, got "${flags.retry}"`);
  if (flags.seed !== undefined && !flags.shuffle) throw new Error("slicetest: --seed goes with --shuffle (--shuffle --seed 1234 repeats a shuffled order)");
  if (flags.seed !== undefined && !/^[1-9]\d*$/.test(flags.seed)) throw new Error(`slicetest: --seed takes a positive whole number, got "${flags.seed}"`);
  if (flags.bail !== undefined && !/^[1-9]\d*$/.test(flags.bail)) throw new Error(`slicetest: --bail takes a positive whole number of failures, e.g. --bail 1, got "${flags.bail}"`);
  if (flags.repeats !== undefined && !/^[1-9]\d*$/.test(flags.repeats)) throw new Error(`slicetest: --repeats takes a positive whole number of extra runs, e.g. --repeats 5, got "${flags.repeats}"`);
  if (flags.timeout !== undefined && !/^[1-9]\d*$/.test(flags.timeout)) throw new Error(`slicetest: --timeout takes a positive number of milliseconds, e.g. --timeout 20000, got "${flags.timeout}"`);
  return {
    ...(flags.update ? { update: true } : {}),
    ...(flags.retry !== undefined ? { retry: Number(flags.retry) } : {}),
    ...(flags.bail !== undefined ? { bail: Number(flags.bail) } : {}),
    ...(flags.repeats !== undefined ? { repeats: Number(flags.repeats) } : {}),
    ...(flags.timeout !== undefined ? { testTimeout: Number(flags.timeout) } : {}),
    ...(flags.shuffle ? { sequence: { shuffle: true, ...(flags.seed ? { seed: Number(flags.seed) } : {}) } } : {}),
    ...(flags.reporter?.length ? { reporters: flags.reporter.map(reporter) } : {}),
    ...(flags["output-file"] ? { outputFile: path.resolve(cwd, flags["output-file"]) } : {}),
    ...(flags.shard ? { shard: flags.shard } : {}),
  };
}

export const OPTIONS = {
  config: { type: "string", short: "c" },
  watch: { type: "boolean", short: "w" },
  name: { type: "string", short: "t" },
  tag: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  force: { type: "boolean" },
  spec: { type: "string" },
  out: { type: "string" },
  uncovered: { type: "boolean" },
  port: { type: "string" },
  diagrams: { type: "string" },
  report: { type: "string" },
  "code-quality": { type: "string" },
  trace: { type: "string" },
  stub: { type: "string" },
  upstream: { type: "string" },
  sql: { type: "string" },
  json: { type: "boolean" },
  update: { type: "boolean", short: "u" },
  reporter: { type: "string", multiple: true },
  "output-file": { type: "string" },
  shard: { type: "string" },
  retry: { type: "string" },
  shuffle: { type: "boolean" },
  seed: { type: "string" },
  bail: { type: "string" },
  repeats: { type: "string" },
  timeout: { type: "string" },
  failed: { type: "boolean" },
  mutate: { type: "boolean" },
  "min-score": { type: "string" },
  run: { type: "boolean" },
} as const;

/**
 * The file filters and `-t` pattern of a run: with `--failed`, those of the scenarios that failed last
 * (`message` says what is run, or that nothing is; then `filters` is absent and nothing should run).
 */
export async function failedSelection(root: string, flags: { failed?: boolean; name?: string }, positionals: string[]): Promise<{ filters?: string[]; name?: string; message?: string }> {
  if (!flags.failed) return { filters: positionals, ...(flags.name !== undefined ? { name: flags.name } : {}) };
  if (flags.name !== undefined || positionals.length) throw new Error("slicetest: --failed chooses the scenarios itself; leave out -t and file filters");
  const failed = await failedRun(root);
  if (!failed) return { message: "slicetest: no scenario failed in the last run, so there is nothing to run again." };
  return { filters: failed.files, name: failed.pattern, message: `slicetest: running the ${failed.count} scenario(s) that failed last time.` };
}

/** parseArgs, with its errors worded for this CLI (and a guess at a misspelt option). */
export function parseCliArgs(argv: string[]) {
  try {
    return parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (e) {
    const err = e as { code?: string; message?: string };
    const unknown = /^Unknown option '(-{1,2}[^']*)'/.exec(err.message ?? "")?.[1];
    if (err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && unknown) {
      const name = unknown.replace(/^-+/, "");
      const near = Object.keys(OPTIONS)
        .map((k) => ({ k, d: editDistance(k, name.toLowerCase()) }))
        .filter(({ k, d }) => d <= Math.max(2, Math.floor(name.length / 3)) || (name.length >= 3 && k.startsWith(name.toLowerCase())))
        .sort((a, b) => a.d - b.d)[0];
      throw new Error(`slicetest: unknown option ${unknown}${near ? `; did you mean --${near.k}?` : ""} (see npx slicetest --help)`);
    }
    // A missing value (`--config` last on the line) and the like: node's own wording says what is wrong.
    throw new Error(`slicetest: ${err.message ?? e} (see npx slicetest --help)`);
  }
}

/** This package's version: the package.json next to dist/ (and next to src/ when run from a checkout). */
export async function packageVersion() {
  const file = new URL("../../package.json", import.meta.url);
  return (JSON.parse(await readFile(file, "utf8")) as { version: string }).version;
}

/** `startVitest` as the installed Vitest takes it: 4 wants the mode ("test") first, 5 dropped it. */
export function compatStart(vitest: typeof import("vitest/node")) {
  const { startVitest, version } = vitest;
  return (Number.parseInt(version, 10) === 4 ? startVitest.bind(null, "test") : startVitest) as typeof startVitest;
}
