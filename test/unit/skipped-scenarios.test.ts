import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { unrunScenarios } from "../../src/cli/unrun-scenarios.js";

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
