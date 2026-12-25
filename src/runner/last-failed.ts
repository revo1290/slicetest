import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** The scenarios that failed when they last ran, per file: what `npx slicetest --failed` runs. */
export function lastFailedFile(root: string) {
  return path.join(root, "node_modules", ".cache", "slicetest", "last-failed.json");
}

export interface ScenarioResult {
  file: string;
  name: string;
  state: string;
}

async function read(root: string): Promise<Record<string, string[]>> {
  try {
    const doc = JSON.parse(await readFile(lastFailedFile(root), "utf8")) as { failed?: Record<string, string[]> };
    return doc.failed ?? {};
  } catch {
    return {};
  }
}

/**
 * Passed scenarios leave the list and failed ones join it; one that didn't run (skipped, filtered) keeps its entry.
 * `results` holds every scenario of each file it names, so an entry it lacks was renamed or deleted.
 */
export async function updateLastFailed(root: string, results: ScenarioResult[]) {
  const failed = await read(root);
  for (const file of new Set(results.map((r) => r.file))) {
    const held = new Set(results.filter((r) => r.file === file).map((r) => r.name));
    const names = failed[file]?.filter((n) => held.has(n));
    if (names?.length) failed[file] = names;
    else delete failed[file];
  }
  for (const { file, name, state } of results) {
    if (state !== "passed" && state !== "failed") continue;
    const names = new Set(failed[file] ?? []);
    if (state === "failed") names.add(name);
    else names.delete(name);
    if (names.size) failed[file] = [...names];
    else delete failed[file];
  }
  const file = lastFailedFile(root);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ failed }, null, 2)}\n`);
}

/** The files and the `-t` pattern that run the scenarios that failed last, or undefined when none did. */
export async function failedRun(root: string) {
  const failed = Object.entries(await read(root)).filter(([file]) => existsSync(file));
  const names = [...new Set(failed.flatMap(([, n]) => n))];
  if (!names.length) return undefined;
  return { files: failed.map(([file]) => file), pattern: namePattern(names), count: failed.reduce((n, [, list]) => n + list.length, 0) };
}

/**
 * Vitest matches `-t` against the full name, suites joined with " > ", so the scenario's own name
 * must end it; a bare substring would also run "it fails twice" for "fails".
 */
export function namePattern(names: string[]) {
  return `(?:^| > )(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|")})$`;
}
