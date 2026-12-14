import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { repoRoot } from "../support/paths.js";

// An entry point that exists for one optional peer may name it; no other entry point may reach it.
const OWN_PEER: Record<string, string> = { "./browser": "playwright" };
// A user may import `scenario` from only one of these, and still needs `toHaveRow` and the other matchers.
const SCENARIO_ENTRIES = [".", "./browser"];

let manifest: { exports: Record<string, { types: string }>; peerDependenciesMeta: Record<string, { optional?: boolean }> };
let out: string;
let emitted: string;

beforeAll(async () => {
  manifest = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  out = await mkdtemp(path.join(os.tmpdir(), "slicetest-dts-"));
  const tsc = path.join(repoRoot, "node_modules/typescript/bin/tsc");
  // Vitest 4 conflicts with the source types, but tsc still emits declarations in the CI matrix.
  const run = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", out], { cwd: repoRoot, encoding: "utf8" });
  emitted = run.stdout + run.stderr;
}, 120_000);

afterAll(async () => {
  await rm(out, { recursive: true, force: true });
});

/** The declaration files an entry point's types reach, and the bare specifiers each one imports. */
async function reach(entry: string) {
  const files = new Set<string>();
  const imports: { file: string; specifier: string }[] = [];
  async function visit(file: string) {
    if (files.has(file)) return;
    files.add(file);
    const contents = await readFile(file, "utf8");
    for (const [, specifier] of contents.matchAll(/(?:\bfrom\s+|\bimport(?:\s+|\())["']([^"']+)["']/g)) {
      if (specifier!.startsWith(".")) await visit(path.resolve(path.dirname(file), specifier!.replace(/\.js$/, ".d.ts")));
      else imports.push({ file: path.relative(out, file), specifier: specifier! });
    }
  }
  const types = manifest.exports[entry]!.types;
  await expect(visit(path.join(out, path.relative(path.join(repoRoot, "dist"), path.resolve(repoRoot, types)))), emitted).resolves.toBeUndefined();
  return { files: [...files].map((file) => path.relative(out, file).split(path.sep).join("/")), imports };
}

test("the declarations reachable from the package's exports resolve without optional peer dependencies", async () => {
  const peers = Object.keys(manifest.peerDependenciesMeta).filter((name) => manifest.peerDependenciesMeta[name]?.optional);
  const violations: string[] = [];
  for (const entry of Object.keys(manifest.exports)) {
    for (const { file, specifier } of (await reach(entry)).imports) {
      if (peers.some((peer) => peer !== OWN_PEER[entry] && (specifier === peer || specifier.startsWith(`${peer}/`)))) violations.push(`${file} imports ${specifier}`);
    }
  }
  expect(violations).toEqual([]);
});

test("an entry point that exports scenario brings the matcher types with it", async () => {
  const missing: string[] = [];
  for (const entry of SCENARIO_ENTRIES) {
    if (!(await reach(entry)).files.includes("assertions/matchers.d.ts")) missing.push(entry);
  }
  expect(missing).toEqual([]);
});
