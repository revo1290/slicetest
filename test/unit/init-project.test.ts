import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { containerPort } from "../../src/cli/init/compose.js";
import { readProject } from "../../src/cli/init/project.js";

async function project(files: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-project-"));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

test("the app is read from backend/ when the root isn't runnable, and says so", async () => {
  const notes: string[] = [];
  const p = await readProject(await project({ "package.json": "{}", "backend/package.json": JSON.stringify({ scripts: { start: "node s.js" }, dependencies: { pg: "1" } }) }), notes);
  expect(p.appDir).toBe("backend");
  expect(p.nodeStart).toBe(true);
  expect(p.deps).toEqual({ pg: "1" });
  expect(notes).toEqual(["app: in backend/ (app.cwd); commands for it run there"]);
});

test("the lockfile picks the package manager; a server framework's frontend scripts aren't the app", async () => {
  const scripts = { start: "x", dev: "y" };
  expect((await readProject(await project({ "package.json": JSON.stringify({ scripts }), "yarn.lock": "" }), [])).pm).toBe("yarn");
  expect((await readProject(await project({ "package.json": JSON.stringify({ scripts }), "pnpm-lock.yaml": "", "yarn.lock": "" }), [])).pm).toBe("pnpm");
  expect((await readProject(await project({ "package.json": JSON.stringify({ scripts }), "bun.lockb": "", "pnpm-lock.yaml": "" }), [])).pm).toBe("bun");
  expect((await readProject(await project({ "package.json": JSON.stringify({ scripts }) }), [])).pm).toBe("npm");
  const rails = await readProject(await project({ "package.json": JSON.stringify({ scripts }), Gemfile: "gem 'rails'\n" }), []);
  expect([rails.nodeStart, rails.nodeDev]).toEqual([false, false]);
});

test(".env.example comes before the other names, and is read from the app's directory", async () => {
  const p = await readProject(await project({ "server/go.mod": "module a\n", "server/.env.sample": "B=2\n", "server/.env.example": "A=1\n", ".env.example": "ROOT=1\n" }), []);
  expect(p.envExample).toEqual({ file: ".env.example", text: "A=1\n" });
  expect((await readProject(await project({ "go.mod": "module a\n" }), [])).envExample).toBeUndefined();
});

test("Django settings are found through manage.py, and pinned unless they read DATABASE_URL", async () => {
  const manage = "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')";
  const pinned = await readProject(await project({ "manage.py": manage, "shop/settings.py": "DATABASES = {}" }), []);
  expect(pinned.django).toEqual({ file: "shop/settings.py", text: "DATABASES = {}", pinned: true });
  const env = await readProject(await project({ "manage.py": manage, "shop/settings.py": "import dj_database_url" }), []);
  expect(env.django?.pinned).toBe(false);
  expect((await readProject(await project({ "package.json": "{}" }), [])).django).toBeUndefined();
});

test("a package.json that isn't valid JSON is named, with the way out", async () => {
  await expect(readProject(await project({ "package.json": "{nope" }), [])).rejects.toThrow("slicetest init: package.json isn't valid JSON");
});

test.each([
  ["6379:6379", 6379],
  ["127.0.0.1:5432:5432/tcp", 5432],
  ["9000", 9000],
  [9000, 9000],
  ["8000-8001:8000", 8000],
  [{ target: 6379 }, 6379],
  [{ target: "nope" }, undefined],
  ["", undefined],
  [undefined, undefined],
  [true, undefined],
])("the container port of %j is %j", (spec, port) => {
  expect(containerPort(spec)).toBe(port);
});
