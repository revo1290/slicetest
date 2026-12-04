import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { schemaLine, schemaRef } from "../../src/config/schema-ref.js";
import { repoRoot } from "../support/paths.js";

const repo = repoRoot;
const { version } = JSON.parse(await readFile(path.join(repo, "package.json"), "utf8"));
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-schema-ref-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function files(root: string, entries: Record<string, string>) {
  for (const [file, content] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

test("an installed slicetest is referenced relative to the file, from any depth", async () => {
  const root = await files(path.join(dir, "installed"), { "package.json": "{}", "node_modules/slicetest/schema/scenario.schema.json": "{}", "node_modules/slicetest/schema/config.schema.json": "{}" });
  expect(schemaRef("config", path.join(root, "slicetest.config.yaml"))).toBe("./node_modules/slicetest/schema/config.schema.json");
  expect(schemaRef("scenario", path.join(root, "scenarios", "smoke.scenario.yaml"))).toBe("../node_modules/slicetest/schema/scenario.schema.json");
  expect(schemaRef("scenario", path.join(root, "a", "b", "x.scenario.yaml"))).toBe("../../node_modules/slicetest/schema/scenario.schema.json");
  expect(schemaLine("scenario", path.join(root, "scenarios", "x.scenario.yaml"))).toBe("# yaml-language-server: $schema=../node_modules/slicetest/schema/scenario.schema.json");
});

test("in a workspace, the node_modules a parent folder holds is found", async () => {
  const root = await files(path.join(dir, "monorepo"), { "package.json": "{}", "node_modules/slicetest/schema/scenario.schema.json": "{}", "apps/api/package.json": "{}" });
  expect(schemaRef("scenario", path.join(root, "apps", "api", "scenarios", "x.scenario.yaml"))).toBe("../../../node_modules/slicetest/schema/scenario.schema.json");
});

test.runIf(process.platform !== "win32")("a pnpm install is referenced through node_modules/slicetest, not the versioned store folder", async () => {
  const root = await files(path.join(dir, "pnpm"), { "package.json": "{}", "node_modules/.pnpm/slicetest@1.0.0/node_modules/slicetest/schema/scenario.schema.json": "{}" });
  await symlink(path.join(root, "node_modules/.pnpm/slicetest@1.0.0/node_modules/slicetest"), path.join(root, "node_modules/slicetest"));
  expect(schemaRef("scenario", path.join(root, "scenarios", "x.scenario.yaml"))).toBe("../node_modules/slicetest/schema/scenario.schema.json");
});

test("a project that declares slicetest but hasn't installed it yet gets the path it will have", async () => {
  const root = await files(path.join(dir, "declared"), { "package.json": JSON.stringify({ devDependencies: { slicetest: "^1.0.0" } }) });
  expect(schemaRef("config", path.join(root, "slicetest.config.yaml"))).toBe("./node_modules/slicetest/schema/config.schema.json");
});

test("this repository references its own schema folder", () => {
  expect(schemaRef("scenario", path.join(repo, "test", "fixtures", "record", "recorded", "x.scenario.yaml"))).toBe("../../../../schema/scenario.schema.json");
});

test("without an installed slicetest (npx from a cache), the URL names this version", async () => {
  const root = await files(path.join(dir, "bare"), { "go.mod": "module x" });
  expect(schemaRef("scenario", path.join(root, "scenarios", "x.scenario.yaml"))).toBe(`https://unpkg.com/slicetest@${version}/schema/scenario.schema.json`);
});
