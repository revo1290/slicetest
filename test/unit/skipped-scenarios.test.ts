import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { includeFor, unrunScenarios } from "../../src/cli/unrun-scenarios.js";

async function project(files: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-unrun-"));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

const scenario = 'import { scenario } from "slicetest/browser";\n';

test("TypeScript scenarios that the YAML include leaves out are named", async () => {
  const root = await project({
    "scenarios/page.test.ts": scenario,
    "scenarios/api.test.mjs": "import { scenario } from 'slicetest';\n",
    "lib/price.test.ts": 'import { test } from "vitest";\n',
    "node_modules/x/a.test.ts": scenario,
  });
  expect(await unrunScenarios(root)).toEqual(["scenarios/api.test.mjs", "scenarios/page.test.ts"]);
});

test("a project whose Vitest config runs them is left alone", async () => {
  const root = await project({ "scenarios/page.test.ts": scenario, "vitest.config.ts": 'import { slicetest } from "slicetest/vitest";\n' });
  expect(await unrunScenarios(root)).toEqual([]);
});

test("the suggested include takes the named scenarios, not the project's own tests", async () => {
  const root = await project({
    "scenarios/a.test.ts": scenario,
    "scenarios/b.test.ts": scenario,
    "src/price.test.ts": 'import { test } from "vitest";\n',
    "src/page.test.tsx": scenario,
  });
  expect(await includeFor(root, await unrunScenarios(root))).toEqual(["scenarios/*.test.ts", "src/page.test.tsx"]);
});

test("a directory name that reads as a glob is escaped", async () => {
  const root = await project({ "app/[id]/page.test.ts": scenario });
  expect(await includeFor(root, await unrunScenarios(root))).toEqual(["app/\\[id\\]/page.test.ts"]);
});

test("a test file that can't be read doesn't stop the run", async () => {
  const root = await project({ "scenarios/page.test.ts": scenario });
  // A junction needs no privilege on Windows, and the type is ignored elsewhere.
  await symlink(path.join(root, "gone"), path.join(root, "scenarios", "broken.test.ts"), "junction");
  expect(await unrunScenarios(root)).toEqual(["scenarios/page.test.ts"]);
});

test("a backslash in a name is escaped too", async () => {
  const root = await project({});
  expect(await includeFor(root, [String.raw`a\b/page.test.ts`])).toEqual([String.raw`a\\b/page.test.ts`]);
});
