import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "venv"]);
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const IMPORTS_SLICETEST = /from\s+["']slicetest(\/browser)?["']/;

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
    if (/^(vitest|vite)(\..+)?\.config\.[cm]?[jt]s$/.test(entry) && (await readFile(path.join(root, entry), "utf8")).includes("slicetest")) return [];
  }
  const found: string[] = [];
  for (const file of await testFiles(root)) {
    if (IMPORTS_SLICETEST.test(await readFile(file, "utf8"))) found.push(path.relative(root, file).split(path.sep).join("/"));
  }
  return found.sort();
}
