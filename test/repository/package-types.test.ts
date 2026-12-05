import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { repoRoot } from "../support/paths.js";

test("the declarations reachable from the package's exports resolve without optional peer dependencies", async () => {
  const manifest = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as {
    exports: Record<string, { types: string }>;
    peerDependenciesMeta: Record<string, { optional?: boolean }>;
  };
  const peers = Object.keys(manifest.peerDependenciesMeta).filter((name) => manifest.peerDependenciesMeta[name]?.optional);
  const out = await mkdtemp(path.join(os.tmpdir(), "slicetest-dts-"));
  try {
    const tsc = path.join(repoRoot, "node_modules/typescript/bin/tsc");
    // Vitest 4 conflicts with the source types, but tsc still emits declarations in the CI matrix.
    const run = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", out], { cwd: repoRoot, encoding: "utf8" });
    const visited = new Set<string>();
    const violations: string[] = [];

    async function visit(file: string) {
      if (visited.has(file)) return;
      visited.add(file);
      const contents = await readFile(file, "utf8");
      for (const [, specifier] of contents.matchAll(/(?:\bfrom\s+|\bimport(?:\s+|\())["']([^"']+)["']/g)) {
        if (specifier!.startsWith(".")) {
          await visit(path.resolve(path.dirname(file), specifier!.replace(/\.js$/, ".d.ts")));
        } else if (peers.some((peer) => specifier === peer || specifier!.startsWith(`${peer}/`))) {
          violations.push(`${path.relative(out, file)} imports ${specifier}`);
        }
      }
    }

    for (const { types } of Object.values(manifest.exports)) {
      const relative = path.relative(path.join(repoRoot, "dist"), path.resolve(repoRoot, types));
      await expect(visit(path.join(out, relative)), run.stdout + run.stderr).resolves.toBeUndefined();
    }
    expect(violations).toEqual([]);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 120_000);
