import { execFileSync } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ResolvedOptions } from "../config/config.js";

/**
 * What a change to a file means in watch mode: `app` reruns every scenario (after `build`),
 * `restart` can't be applied by a rerun and only gets a hint, undefined is not slicetest's business.
 */
export type WatchChange = { kind: "app" } | { kind: "restart"; reason: string };

// Directories that hold what builds, runs and tools write, so a rerun that writes there doesn't rerun again.
const GENERATED_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".tox",
  "target", "build", "dist", "out", "bin", "obj", "_build", "deps", "vendor", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache",
  ".parcel-cache", "coverage", "tmp", "log", "logs", ".gradle", ".idea", ".vscode", ".dart_tool", "__snapshots__", ".slicetest",
]);
const GENERATED_FILES = /(\.(log|pid|pyc|pyo|sqlite3?|db|db-journal|db-wal|db-shm|swp|swo|snap|tmp)|~|-journal|-wal|-shm|\.DS_Store)$/i;

/** The directories whose files make up the app and its services (their `cwd`, resolved against the root). */
export function appDirs(opts: Pick<ResolvedOptions, "root" | "app" | "services">) {
  const dirs = [opts.app, ...Object.values(opts.services)].map((p) => path.resolve(opts.root, p.cwd ?? "."));
  // A directory inside another one is already watched with it.
  return [...new Set(dirs)].filter((d, _, all) => !all.some((o) => o !== d && inside(d, o)));
}

/** Files and directories a rerun can't pick up: the template database is migrated once per run. */
export function restartInputs(opts: Pick<ResolvedOptions, "root" | "db">, configFiles: string[]) {
  const m = opts.db.migrate;
  const migrations = !m ? [] : "atlas" in m ? [path.resolve(opts.root, m.atlas.dir.replace(/^file:\/\//, ""))] : "sql" in m ? [path.resolve(opts.root, m.sql)] : (m.inputs ?? []).map((p) => path.resolve(opts.root, p));
  return {
    migrations,
    config: configFiles.map((f) => path.resolve(f)),
  };
}

export interface WatchFilter {
  /** A test file or scenario: Vitest reruns it on its own. */
  isTest(file: string): boolean;
  /** Ignored by version control (logs, databases, build outputs the project lists). */
  isIgnored(file: string): boolean;
  /** A directory slicetest itself writes to during a run (`--diagrams`). */
  outputs?: string[];
}

export function classifyChange(file: string, opts: Pick<ResolvedOptions, "root" | "app" | "services" | "db">, filter: WatchFilter, configFiles: string[] = []): WatchChange | undefined {
  const abs = path.resolve(file);
  const { migrations, config } = restartInputs(opts, configFiles);
  if (config.some((c) => same(c, abs))) return { kind: "restart", reason: `${rel(opts.root, abs)} is the slicetest config` };
  if (migrations.some((m) => same(m, abs) || inside(abs, m))) return { kind: "restart", reason: `${rel(opts.root, abs)} is a migration; the template database is migrated once per run` };
  const dir = appDirs(opts).find((d) => inside(abs, d));
  if (!dir) return undefined;
  if (path.relative(dir, abs).split(path.sep).some((part) => GENERATED_DIRS.has(part))) return undefined;
  if (GENERATED_FILES.test(abs) || /\.scenario\.ya?ml$/.test(abs)) return undefined;
  if (filter.outputs?.some((o) => same(o, abs) || inside(abs, o))) return undefined;
  if (filter.isTest(abs) || filter.isIgnored(abs)) return undefined;
  return { kind: "app" };
}

/**
 * Modification times of the files under the app's directories, minus generated ones: `slicetest session`
 * compares two of these instead of watching, so a request right after an edit can't arrive before the event.
 */
export async function sourceTimes(opts: Pick<ResolvedOptions, "root" | "app" | "services">, extra: string[] = []) {
  const times = new Map<string, number>();
  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (e) => {
        const file = path.join(dir, e.name);
        if (e.isDirectory()) return GENERATED_DIRS.has(e.name) ? undefined : walk(file);
        if (!e.isFile() || GENERATED_FILES.test(e.name)) return;
        const info = await stat(file).catch(() => undefined);
        if (info) times.set(file, info.mtimeMs);
      }),
    );
  };
  const one = async (file: string) => {
    const info = await stat(file).catch(() => undefined);
    if (info?.isDirectory()) return walk(file);
    if (info) times.set(file, info.mtimeMs);
  };
  await Promise.all([...appDirs(opts), ...extra].map(one));
  return times;
}

/**
 * `git check-ignore` for one file, remembered. Outside a repository (or without git) nothing is ignored
 * beyond the built-in list. Synchronous: Vitest asks its watch triggers synchronously.
 */
export function gitIgnored(root: string): (file: string) => boolean {
  const seen = new Map<string, boolean>();
  let git = true;
  return (file) => {
    if (!git) return false;
    const known = seen.get(file);
    if (known !== undefined) return known;
    let ignored = false;
    try {
      execFileSync("git", ["check-ignore", "-q", "--", file], { cwd: root, stdio: "ignore", windowsHide: true });
      ignored = true;
    } catch (e) {
      const status = (e as { status?: number | null }).status;
      // 1: not ignored. 128 or a missing git: not a repository, so stop asking.
      if (status !== 1) git = false;
    }
    seen.set(file, ignored);
    return ignored;
  };
}

function inside(file: string, dir: string) {
  const r = path.relative(dir, file);
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
}

function same(a: string, b: string) {
  return path.relative(a, b) === "";
}

function rel(root: string, file: string) {
  return path.relative(root, file).replace(/\\/g, "/") || file;
}
