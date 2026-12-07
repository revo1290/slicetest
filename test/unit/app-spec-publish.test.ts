import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

// Windows refuses to rename over a file that exists and may be open, which Linux allows: EPERM or EBUSY.
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      if (existsSync(to)) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
      return fs.rename(from, to);
    },
  };
});

const { fetchAppSpec } = await import("../../src/runner/startup.js");
const { appSpecFile } = await import("../../src/protocols/openapi.js");

const SPEC = JSON.stringify({ openapi: "3.0.0", info: { title: "t", version: "1" }, paths: { "/x": { get: { responses: { "200": { description: "ok" } } } } } });
let server: ReturnType<typeof createServer>;
let url: string;
let dir: string;
beforeAll(async () => {
  server = createServer((_, res) => res.end(SPEC));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(path.join(os.tmpdir(), "slicetest-spec-"));
});
afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(`${dir}.spec.json`, { force: true });
});

test("a worker that finds the spec already published by another one still gets it, where the OS won't rename over it", async () => {
  await fetchAppSpec(url, "/spec", dir);
  expect(existsSync(appSpecFile(dir))).toBe(true);
  // The second worker's rename is refused; its spec is the same one, and the first worker's file is complete.
  await expect(fetchAppSpec(url, "/spec", dir)).resolves.toBeDefined();
  expect(readFileSync(appSpecFile(dir), "utf8")).toBe(SPEC);
  expect(readdirSync(os.tmpdir()).filter((f) => f.startsWith(`${path.basename(dir)}.spec.json.`))).toEqual([]);
});

test("a rename that fails with nothing published is still an error", async () => {
  const missing = path.join(dir, "no", "such", "dir");
  await expect(fetchAppSpec(url, "/spec", missing)).rejects.toThrow();
});
