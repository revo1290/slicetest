import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, test } from "vitest";
import { serveMcp } from "../../src/session/mcp.js";
import { serveSession, sessionFile, waitForSession } from "../../src/session/session-cli.js";
import { loadConfigFile } from "../../src/runner/vitest-plugin.js";
import { fixtures, repoRoot } from "../support/paths.js";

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
    // Nor does it act as the database's user, who could end the app's connections.
    expect((await call("session_db", { sql: "SELECT current_user AS u" })).text).toMatch(/^\{"u":"[^"]+_ro_[0-9a-f]{8}"\}\n$/);
    expect((await call("session_db", { sql: "SELECT pg_read_file('PG_VERSION')" })).isError).toBe(true);
    expect(await call("session_stop")).toEqual({ isError: false, text: "Session stopped.\n" });
  } finally {
    // A failed expectation skips session_stop above; without this, `served` never settles and hides the failure.
    await call("session_stop");
    await mcp.close();
    await served;
    await rm(sessionFile(fixture), { force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test("format: json answers carry schemaVersion and match their command's entry in schema/session-output.schema.json", { timeout: 120_000 }, async () => {
  const schema = JSON.parse(readFileSync(path.join(repoRoot, "schema/session-output.schema.json"), "utf8"));
  const ajv = new Ajv2020({ strict: false, allErrors: true }).addSchema(schema);
  const matches = (command: string, text: string) => {
    const value = JSON.parse(text);
    const validate = ajv.getSchema(`${schema.$id}#/$defs/${command}`)!;
    expect(value.schemaVersion, command).toBe(1);
    expect(validate(value), `${command}: ${JSON.stringify(validate.errors)}\n${text}`).toBe(true);
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-mcp-json-"));
  const setup = { stateFile: path.join(dir, "ready.json"), token: randomBytes(16).toString("hex"), configFile: config };
  const served = serveSession(config, loadConfigFile(fixture, "slicetest.config.yaml"), setup);
  const ready = await waitForSession(setup.stateFile, served);
  await mkdir(path.dirname(sessionFile(fixture)), { recursive: true });
  await writeFile(sessionFile(fixture), JSON.stringify({ ...ready, token: setup.token }));
  const saved = path.join(fixture, "scenarios", `mcp-json-${process.pid}.scenario.yaml`);
  const { mcp, call } = await connect();
  const json = async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, { ...args, format: "json" })).text;
  try {
    matches("status", await json("session_status"));
    matches("stub", await json("session_stub", { name: "slack", method: "POST", path: "/hook", body: { ok: true } }));
    matches("request", await json("session_request", { method: "POST", path: "/polls", json: { title: "Tea?" } }));
    matches("request", await json("session_request", { method: "POST", path: "/polls/1/votes", json: { choice: "a" } }));
    matches("make", await json("session_make", { table: "polls", rows: { title: "Coffee?" } }));
    matches("db", await json("session_db", { table: "polls" }));
    matches("save", await json("session_save", { name: "mcp-json", out: path.relative(fixture, saved) }));
    matches("reset", await json("session_reset"));
    matches("stop", await json("session_stop"));
  } finally {
    // A failed expectation skips session_stop above; without this, `served` never settles and hides the failure.
    await call("session_stop");
    await mcp.close();
    await served;
    await rm(sessionFile(fixture), { force: true });
    await rm(dir, { recursive: true, force: true });
    await rm(saved, { force: true });
    await rmdir(path.dirname(saved)).catch(() => {});
  }
});
