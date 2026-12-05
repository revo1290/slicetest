import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { ResolvedOptions } from "../config/config.js";

const exec = promisify(execFile);

export async function buildAll(opts: Pick<ResolvedOptions, "app" | "services" | "root">) {
  const processes = [["app", opts.app], ...Object.entries(opts.services).map(([n, s]) => [`service ${n}`, s] as const)] as const;
  await Promise.all(
    processes
      .filter(([, p]) => p.build)
      .map(async ([label, p]) => {
        try {
          // The process's literal settings apply to its build too: Next.js inlines NEXT_PUBLIC_* at build
          // time. Values with placeholders ({{db.url}}, …) don't exist yet and are left out.
          const literal = Object.fromEntries(Object.entries(p.env ?? {}).filter(([, v]) => !v.includes("{{")));
          await exec(p.build!, [], { cwd: path.resolve(opts.root, p.cwd ?? "."), env: { ...process.env, ...literal }, shell: true, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
        } catch (e) {
          const err = e as { stdout?: string; stderr?: string; message: string };
          const output = `${err.stdout ?? ""}${err.stderr ?? ""}`.trim().split("\n").slice(-40).join("\n");
          throw new Error(`slicetest: ${label} build failed: ${p.build}\n${output || err.message}`);
        }
      }),
  );
}
