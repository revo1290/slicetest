import { createRequire } from "node:module";

const VITEST_RANGE = "4.1.12 or later";

/** The range of package.json's peerDependencies: ^4.1.12 || ^5.0.3. Older than 4 can't run at all. */
export function vitestSupport(version: string): { status: "ok" | "warn" | "fail"; hint?: string } {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map((n) => Number.parseInt(n, 10));
  if (major < 4) return { status: "fail", hint: `slicetest needs Vitest ${VITEST_RANGE}, and this project has Vitest ${version}. Upgrade it (npm i -D vitest@latest), or run slicetest from a folder with its own package.json.` };
  const tested = major === 4 ? minor > 1 || (minor === 1 && patch >= 12) : major === 5 && (minor > 0 || patch >= 3);
  return tested ? { status: "ok" } : { status: "warn", hint: `slicetest is tested with Vitest ^4.1.12 || ^5.0.3; upgrade if a run misbehaves (npm i -D vitest@latest)` };
}

export interface VitestProbe {
  node: () => Promise<typeof import("vitest/node")>;
  version: () => string;
}

// Resolved from slicetest, so it is the Vitest a run gets, not one elsewhere in the tree.
export const installedVitest: VitestProbe = {
  node: () => import("vitest/node"),
  version: () => (createRequire(import.meta.url)("vitest/package.json") as { version: string }).version,
};

/** `vitest/node`, or why it can't run slicetest. The version comes from the package: Vitest 2 doesn't export one. */
export async function loadVitest(probe: VitestProbe = installedVitest) {
  const version = probe.version();
  const support = vitestSupport(version);
  if (support.status === "fail") throw new Error(support.hint);
  try {
    return await probe.node();
  } catch (e) {
    const message = (e as Error).message;
    const vite = /node_modules[\\/]vite[\\/]/.test(message) ? "\nThe Vite installed next to it is older than it needs: npm i -D vite@latest" : "";
    throw new Error(`slicetest: Vitest ${version} didn't load: ${message}${vite}`);
  }
}
