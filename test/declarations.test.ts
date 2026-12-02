import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

// Optional peers may be missing for package users; a `skipLibCheck: false` project then can't resolve them.
test("the declarations reachable from the package's entry points don't import optional peer dependencies", async () => {
  const root = path.join(import.meta.dirname, "..");
  const out = await mkdtemp(path.join(os.tmpdir(), "slicetest-dts-"));
  try {
    const tsc = path.join(root, "node_modules/typescript/bin/tsc");
    // Not a clean compile: CI swaps in Vitest 4 after the build, and the source doesn't type-check against it. tsc still emits.
    const run = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", out], { cwd: root, encoding: "utf8" });
    const files = new Map<string, string>();
    for (const f of await readdir(out)) if (f.endsWith(".d.ts")) files.set(f, await readFile(path.join(out, f), "utf8"));
    expect(files.has("index.d.ts"), run.stdout + run.stderr).toBe(true);
    const reached = new Set<string>();
    const visit = (name: string) => {
      if (reached.has(name) || !files.has(name)) return;
      reached.add(name);
      for (const m of files.get(name)!.matchAll(/(?:from |import\()"\.\/([^"]+)\.js"/g)) visit(`${m[1]}.d.ts`);
    };
    for (const e of ["index.d.ts", "vitest.d.ts", "yaml.d.ts"]) visit(e);
    expect(reached).toContain("grpc.d.ts");
    const peers = ["protobufjs", "mysql2", "@modelcontextprotocol/sdk"];
    expect([...reached].filter((f) => peers.some((p) => files.get(f)!.includes(`"${p}`)))).toEqual([]);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 120_000);
