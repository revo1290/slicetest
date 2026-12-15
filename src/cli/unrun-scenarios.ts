import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "venv"]);
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const IMPORTS_SLICETEST = /from\s+["']slicetest(\/browser)?["']/;
const read = (file: string) => readFile(file, "utf8").catch(() => "");
const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

async function testFiles(dir: string, out: string[] = []) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) await testFiles(path.join(dir, entry.name), out);
    } else if (TEST_FILE.test(entry.name)) out.push(path.join(dir, entry.name));
  }
  return out;
}

/**
 * The TypeScript scenarios under `root` that a plain `npx slicetest` would pass over in silence (its default
 * include is YAML only). None when a Vitest config there uses the plugin: they are run through it.
 */
export async function unrunScenarios(root: string) {
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    if (/^(vitest|vite)(\..+)?\.config\.[cm]?[jt]s$/.test(entry) && (await read(path.join(root, entry))).includes("slicetest")) return [];
  }
  const found: string[] = [];
  for (const file of await testFiles(root)) {
    if (IMPORTS_SLICETEST.test(await read(file))) found.push(relative(root, file));
  }
  return found.sort();
}

/** `include` entries for `found`. Not `**\/*.test.ts`: that would run the project's own unit tests too. */
export async function includeFor(root: string, found: readonly string[]) {
  const all = (await testFiles(root)).map((file) => relative(root, file));
  const kind = (file: string) => `${path.posix.dirname(file)}/*${TEST_FILE.exec(file)![0]}`;
  const literal = (file: string) => file.replace(/[\\[\]{}()*?!]/g, "\\$&");
  const entries = found.map((file) => {
    const same = all.filter((other) => kind(other) === kind(file));
    // A folder of scenarios only is one pattern, so the next file added there runs too.
    if (same.length < 2 || !same.every((other) => found.includes(other))) return literal(file);
    const dir = path.posix.dirname(file);
    return `${dir === "." ? "" : `${literal(dir)}/`}*${TEST_FILE.exec(file)![0]}`;
  });
  return [...new Set(entries)];
}
