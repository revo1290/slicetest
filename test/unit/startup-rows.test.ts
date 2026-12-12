import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { noteStartupRows, rowsWrittenAtStartup } from "../../src/runner/startup.js";

afterEach(() => vi.restoreAllMocks());

test("a start-up directory that is gone doesn't stop the notice", async () => {
  const text = written();
  await noteStartupRows([["users", 1]], path.join(os.tmpdir(), "slicetest-gone", "nope"));
  expect(text().join("")).toContain("the app wrote rows at start-up (users: 1)");
});

const written = () => {
  const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return () => write.mock.calls.map(([text]) => String(text));
};

test("only tables that gained rows while the app started count, by how many", () => {
  const before = new Map([["roles", 1], ["users", 0], ["orders", 4]]);
  const after = new Map([["roles", 1], ["users", 1], ["orders", 6], ["audit", 2]]);

  expect(rowsWrittenAtStartup(before, after)).toEqual([["users", 1], ["orders", 2], ["audit", 2]]);
});

test("the notice names the tables and the two ways to keep the rows, and cuts a long list", async () => {
  const lines = written();

  await noteStartupRows([["users", 1], ["roles", 2]]);
  await noteStartupRows(["a", "b", "c", "d", "e", "f"].map((t) => [t, 1] as const));

  expect(lines()).toEqual([
    "slicetest: the app wrote rows at start-up (users: 1, roles: 2). They are emptied before every scenario; put them in db.seed, or keep the table with db.keep.\n",
    "slicetest: the app wrote rows at start-up (a: 1, b: 1, c: 1, d: 1, e: 1, …). They are emptied before every scenario; put them in db.seed, or keep the table with db.keep.\n",
  ]);
});

test("with a marker directory only the first start says it, and nothing is said without rows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-startup-test-"));
  const lines = written();
  try {
    await noteStartupRows([], dir);
    await noteStartupRows([["users", 1]], dir);
    await noteStartupRows([["users", 1]], dir);

    expect(lines()).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
