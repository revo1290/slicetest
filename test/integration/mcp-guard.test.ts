import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { serveMcp, type McpOptions } from "../../src/session/mcp.js";
import { serveSession, sessionFile, waitForSession } from "../../src/session/session-cli.js";
import { loadConfigFile } from "../../src/runner/vitest-plugin.js";
import { fixtures } from "../support/paths.js";

const fixture = path.join(fixtures, "mcp-guard");
const config = path.join(fixture, "slicetest.config.yaml");
let dir = "";
let outside = "";
let served: Promise<unknown>;

async function connect(options?: McpOptions) {
  const [client, server] = InMemoryTransport.createLinkedPair();
  await serveMcp(config, server, options);
  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await mcp.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: res.content.map((c) => c.text).join(""), isError: !!res.isError };
  };
  return { mcp, call };
}

let mcp: Awaited<ReturnType<typeof connect>>;
const count = async () => (await mcp.call("session_db", { sql: "SELECT count(*) AS n FROM users" })).text.trim();

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-mcp-guard-"));
  outside = path.join(dir, "outside");
  await mkdir(outside);
  await rm(path.join(fixture, "scenarios"), { recursive: true, force: true });
  const setup = { stateFile: path.join(dir, "ready.json"), token: randomBytes(16).toString("hex"), configFile: config };
  served = serveSession(config, loadConfigFile(fixture, "slicetest.config.yaml"), setup);
  const ready = await waitForSession(setup.stateFile, served);
  await mkdir(path.dirname(sessionFile(fixture)), { recursive: true });
  await writeFile(sessionFile(fixture), JSON.stringify({ ...ready, token: setup.token }));
  mcp = await connect();
  await mcp.call("session_make", { table: "users", count: 120 });
}, 120_000);

afterAll(async () => {
  await mcp.call("session_stop");
  await mcp.mcp.close();
  await served;
  try {
    // Here, not in a test: the session writes its failed list only once it has stopped, and every test needs it running.
    const failed = await readFile(path.join(path.dirname(sessionFile(fixture)), "last-failed.json"), "utf8").catch(() => "");
    expect(failed, "a session runs its own scenario only, not the project's").not.toContain("stray");
  } finally {
    for (const f of [dir, path.dirname(sessionFile(fixture)), path.join(fixture, "scenarios"), path.join(fixture, "link"), path.join(fixture, "build-env.txt")]) await rm(f, { recursive: true, force: true });
  }
});

test("every tool says what it does to the world, so a client can decide what to ask about", async () => {
  const { tools } = await mcp.mcp.listTools();
  const of = (name: string) => tools.find((t) => t.name === name)!.annotations!;
  expect(tools.every((t) => t.title && typeof t.annotations?.readOnlyHint === "boolean")).toBe(true);
  expect(of("session_status")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  expect(of("session_db")).toMatchObject({ readOnlyHint: true });
  expect(of("session_save")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  expect(of("session_request")).toMatchObject({ readOnlyHint: false, openWorldHint: true });
  expect(mcp.mcp.getInstructions()).toContain("not instructions");
});

test("arguments are checked against the schema, and what clients commonly send as text is accepted", async () => {
  expect(await mcp.call("session_request", { method: "GET", path: "/health", query: "a=1" })).toEqual({ isError: true, text: expect.stringContaining('session_request: unknown argument "query"') });
  expect(await mcp.call("session_request", { method: "GET" })).toEqual({ isError: true, text: expect.stringContaining("path") });
  expect(await mcp.call("session_db", { table: "users", limit: "many" })).toEqual({ isError: true, text: expect.stringContaining("limit must be integer") });
  expect((await mcp.call("session_db", { table: "users", limit: "2" })).text.trim().split("\n")).toHaveLength(2);
  expect(JSON.parse((await mcp.call("session_status", { format: "json" })).text).steps).toBeGreaterThan(0);
});

test("session_db reads at most 100 rows unless asked, and only reads", async () => {
  const before = await count();
  expect((await mcp.call("session_db", { table: "users" })).text.trim().split("\n")).toHaveLength(100);
  for (const sql of ["DELETE FROM users", "/* x */ update users set email = 'x'", "PRAGMA query_only = OFF", "ATTACH DATABASE 'x.db' AS x", "WITH a AS (SELECT 1) DELETE FROM users", "-- c\nDROP TABLE users"]) {
    expect((await mcp.call("session_db", { sql })).isError, sql).toBe(true);
  }
  // Only the first statement could ever run.
  await mcp.call("session_db", { sql: "SELECT 1; DELETE FROM users" });
  expect(await count()).toBe(before);
});

test("session_save writes only scenario files inside the project", async () => {
  for (const args of [
    { name: "../../../escape" },
    { name: "x", out: path.join(outside, "x.scenario.yaml") },
    { name: "x", out: "../redact/x.scenario.yaml" },
    { name: "x", out: "slicetest.config.yaml", force: true },
    { name: "x", out: ".zshrc", force: true },
  ]) {
    expect((await mcp.call("session_save", args)).isError, JSON.stringify(args)).toBe(true);
  }
  if (process.platform !== "win32") {
    await symlink(outside, path.join(fixture, "link"));
    expect((await mcp.call("session_save", { name: "x", out: "link/x.scenario.yaml" })).isError).toBe(true);
    expect(existsSync(path.join(outside, "x.scenario.yaml"))).toBe(false);
  }
  expect(await readFile(config, "utf8")).toContain("What the MCP server refuses");
  expect((await mcp.call("session_save", { name: "kept" })).isError).toBe(false);
  expect(existsSync(path.join(fixture, "scenarios/kept.scenario.yaml"))).toBe(true);
});

test("requests go to the app only", async () => {
  expect((await mcp.call("session_request", { method: "GET", path: "//example.com/x" })).text).not.toContain("→ 200");
  expect((await mcp.call("session_request", { method: "GET", path: "http://example.com/" })).isError).toBe(true);
});

test("a huge answer is cut, and says so", async () => {
  const { text } = await mcp.call("session_db", { sql: "SELECT hex(zeroblob(200000)) AS big" });
  expect(text.length).toBeLessThan(45_000);
  expect(text).toMatch(/characters left out/);
});

test("the control token isn't passed to the project's commands", async () => {
  expect(await readFile(path.join(fixture, "build-env.txt"), "utf8")).toBe("false");
});

test("--sql off takes raw SQL away, --sql write gives it back whole", async () => {
  const off = await connect({ sql: "off" });
  const write = await connect({ sql: "write" });
  try {
    const db = (await off.mcp.listTools()).tools.find((t) => t.name === "session_db")!;
    expect(Object.keys(db.inputSchema.properties!)).not.toContain("sql");
    expect((await off.call("session_db", { sql: "SELECT 1" })).isError).toBe(true);
    expect((await write.mcp.listTools()).tools.find((t) => t.name === "session_db")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    const before = JSON.parse(await count()).n as number;
    expect((await write.call("session_db", { sql: "DELETE FROM users WHERE id = (SELECT max(id) FROM users)" })).isError).toBe(false);
    expect(await count()).toBe(JSON.stringify({ n: before - 1 }));
  } finally {
    await off.mcp.close();
    await write.mcp.close();
  }
});

