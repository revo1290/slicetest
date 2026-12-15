import { expect, test } from "vitest";
import { loadVitest, vitestSupport } from "../../src/cli/vitest-support.js";

test.each([
  ["4.1.12", "ok"],
  ["5.0.3", "ok"],
  ["5.3.0", "ok"],
  ["4.1.8", "warn"],
  ["5.0.0", "warn"],
  ["6.0.0", "warn"],
  ["2.1.9", "fail"],
  ["3.2.4", "fail"],
])("Vitest %s is %s", (version, status) => {
  expect(vitestSupport(version).status).toBe(status);
});

// Vitest 2's `vitest/node` has no `version` export: comparing it let the run start, ran the project's own tests and watched.
test("a Vitest too old to export its version is refused, by the version of its package", async () => {
  const load = loadVitest({ node: async () => ({}) as never, version: () => "2.1.9" });
  await expect(load).rejects.toThrow(/needs Vitest 4\.1\.12 or later, and this project has Vitest 2\.1\.9.*vitest@latest/s);
});

test("a Vitest that can't load next to an older Vite says which to update", async () => {
  const node = async () => {
    throw new Error(`Package subpath './module-runner' is not defined by "exports" in /p/node_modules/vite/package.json imported from /p/node_modules/vitest/dist/node.js`);
  };
  await expect(loadVitest({ node, version: () => "5.1.2" })).rejects.toThrow(/Vitest 5\.1\.2 didn't load.*module-runner.*npm i -D vite@latest/s);
});
