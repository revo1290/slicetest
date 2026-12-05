import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "vitest";
import { serveMcp } from "../../src/session/mcp.js";
import { serveSession, sessionFile, waitForSession } from "../../src/session/session-cli.js";
import { loadConfigFile } from "../../src/runner/vitest-plugin.js";
import { fixtures } from "../support/paths.js";

const fixture = path.join(fixtures, "session");
const config = path.join(fixture, "slicetest.config.yaml");

async function connect() {
  const [client, server] = InMemoryTransport.createLinkedPair();
  await serveMcp(config, server);
  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await mcp.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
    return { text: res.content.map((c) => c.text).join(""), isError: !!res.isError };
  };
  return { mcp, call };
}

test("the session commands are tools with JSON Schema arguments, and a failure is a result the agent can read", async () => {
  const { mcp, call } = await connect();
  try {
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual(["session_start", "session_request", "session_stub", "session_make", "session_db", "session_reset", "session_save", "session_status", "session_stop"]);
    expect(tools.find((t) => t.name === "session_request")?.inputSchema).toMatchObject({ type: "object", required: ["method", "path"] });
    expect(mcp.getInstructions()).toContain("session_start");

    await rm(sessionFile(fixture), { force: true });
    expect(await call("session_status")).toEqual({ isError: true, text: expect.stringContaining("no session is running") });
    expect(await call("nope")).toEqual({ isError: true, text: 'slicetest: unknown tool "nope"' });
  } finally {
    await mcp.close();
  }
});

test("a tool runs the same command as the CLI: a request's report comes back as text, or as JSON", { timeout: 120_000 }, async () => {
  // The worker side in this process (`session start` itself runs the built CLI: test/mcp-dist.mjs).
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-mcp-test-"));
  const setup = { stateFile: path.join(dir, "ready.json"), token: randomBytes(16).toString("hex"), configFile: config };
  const served = serveSession(config, loadConfigFile(fixture, "slicetest.config.yaml"), setup);
  const ready = await waitForSession(setup.stateFile, served);
  await mkdir(path.dirname(sessionFile(fixture)), { recursive: true });
  await writeFile(sessionFile(fixture), JSON.stringify({ ...ready, token: setup.token }));
  const { mcp, call } = await connect();
  try {
    expect(await call("session_stub", { name: "slack", method: "POST", path: "/hook", body: { ok: true } })).toEqual({ isError: false, text: "Stub slack answers: POST /hook\n" });
    const report = await call("session_request", { method: "POST", path: "/polls", json: { title: "Tea?" } });
    expect(report.isError).toBe(false);
    expect(report.text).toMatch(/^POST \/polls → 201/);
    expect(report.text).toContain("votes: 1 inserted");
    const json = JSON.parse((await call("session_request", { method: "GET", path: "/polls/1", format: "json" })).text);
    expect(json.response.json).toEqual({ id: 1, title: "Tea?" });
    expect(await call("session_make", { table: "polls", rows: { title: "Coffee?" } })).toEqual({ isError: false, text: 'polls: {"id":2,"title":"Coffee?"}\n' });
    // Raw SQL only reads on Postgres too, however it is dressed up.
    for (const sql of [
      "DELETE FROM votes",
      "SELECT 1; COMMIT; DELETE FROM votes",
      "WITH gone AS (DELETE FROM votes RETURNING 1) SELECT count(*) FROM gone",
      "COPY (SELECT 1) TO PROGRAM 'true'",
      "EXPLAIN ANALYZE DELETE FROM votes",
      "WITH a AS (SELECT set_config('transaction_read_only', 'off', true)) DELETE FROM votes",
    ]) {
      expect((await call("session_db", { sql })).isError, sql).toBe(true);
    }
    expect((await call("session_db", { sql: "SELECT count(*) AS n FROM votes" })).text).toBe('{"n":1}\n');
    expect(await call("session_stop")).toEqual({ isError: false, text: "Session stopped.\n" });
  } finally {
    await mcp.close();
    await served;
    await rm(sessionFile(fixture), { force: true });
    await rm(dir, { recursive: true, force: true });
  }
});
