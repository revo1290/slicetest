import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, rmdir, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parse } from "yaml";
import { expect, test } from "vitest";
import { control, serveSession, waitForSession, type SessionState } from "../../src/session/session-cli.js";
import { formatReport, type RequestReport } from "../../src/reporting/session-report.js";
import { loadConfigFile } from "../../src/runner/vitest-plugin.js";
import { fixtures, repoRoot } from "../support/paths.js";

const fixture = path.join(fixtures, "session");
const config = path.join(fixture, "slicetest.config.yaml");
const version = path.join(fixture, "version.mjs");
const saved = path.join(fixture, "scenarios/poll-votes.scenario.yaml");

/** The worker side of `session start`, in this process: a nested Vitest that serves the control URL. */
async function open() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-session-test-"));
  const setup = { stateFile: path.join(dir, "ready.json"), token: randomBytes(16).toString("hex"), configFile: config };
  const served = serveSession(config, loadConfigFile(fixture, "slicetest.config.yaml"), setup);
  const state = await waitForSession(setup.stateFile, served);
  const call = <T = unknown>(action: string, payload: Record<string, unknown> = {}) => control<T>({ ...state, token: setup.token } as SessionState, action, payload);
  return {
    call,
    request: (payload: Record<string, unknown>) => call<RequestReport>("request", payload),
    async close() {
      await call("stop").catch(() => {});
      await served;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a session reports what each request did, restarts the app when it exits or its source changes, and saves a scenario that passes", { timeout: 180_000 }, async () => {
  const session = await open();
  try {
    await session.call("stub", { name: "slack", method: "POST", path: "/hook", status: 200, body: { ok: true } });
    const created = await session.request({ method: "POST", path: "/polls", json: { title: "Tea?" } });
    expect(created.response).toMatchObject({ status: 201, json: { id: 1 } });
    expect(Object.keys(created.changes)).toEqual(["polls", "votes"]);
    expect(created.changes.votes!.inserted).toEqual([{ id: 1, poll_id: 1, choice: "a" }]);
    expect(created.stubCalls.map((c) => `${c.stub} ${c.method} ${c.path} ${c.status}`)).toEqual(["slack POST /hook 200", "slack POST /hook 200"]);
    expect(created.sql?.count).toBeGreaterThanOrEqual(2);
    expect(created.output.app).toContain("creating poll Tea?");
    const text = formatReport(created);
    expect(text).toMatch(/^POST \/polls → 201 \(\d+ms\)/);
    expect(text).toContain('database changes:\n  polls: 1 inserted\n    + {"id":1,"title":"Tea?"}\n  votes: 1 inserted');
    expect(text).toContain("stub calls:\n  slack: POST /hook → 200\n  slack: POST /hook → 200");

    // Only this request's effects, not the earlier ones.
    const read = await session.request({ method: "GET", path: "/polls/1" });
    expect(read.response?.json).toEqual({ id: 1, title: "Tea?" });
    expect(read.changes).toEqual({});
    expect(read.stubCalls).toEqual([]);
    expect(formatReport(read)).toContain("database changes: (none)");

    // A call no route answers comes with the closest route and how it differs.
    const notified = await session.request({ method: "POST", path: "/notify" });
    expect(notified.stubCalls).toMatchObject([{ stub: "slack", method: "POST", path: "/chat.postMessage", status: 501, matched: false }]);
    expect(notified.stubCalls[0]!.explain).toContain("closest route POST /hook");
    expect(formatReport(notified)).toContain("slack: POST /chat.postMessage → 501 (no route matched)\n    closest route POST /hook");

    const crashed = await session.request({ method: "POST", path: "/crash" });
    expect(crashed.response).toBeUndefined();
    expect(crashed.exits.join("\n")).toMatch(/app exited \(code 3/);
    expect(formatReport(crashed)).toContain("→ no response");
    const after = await session.request({ method: "GET", path: "/health" });
    expect(after.response?.status).toBe(200);
    expect(after.notes.join("\n")).toContain("the app had exited; restarted it");

    // The app's source changed: restarted before the next request.
    await writeFile(version, "export const VERSION = 2;\n");
    const changed = await session.request({ method: "GET", path: "/version" });
    expect(changed.response?.json).toEqual({ version: 2 });
    expect(changed.notes.join("\n")).toContain("version.mjs changed; rebuilt and restarted the app");

    // A migration can't be applied to the running session: it says so, once.
    const later = new Date(Date.now() + 5000);
    await utimes(path.join(fixture, "schema.sql"), later, later);
    const migrated = await session.request({ method: "GET", path: "/health" });
    expect(migrated.notes).toEqual(["schema.sql is a migration; the template database is migrated once per run; stop the session and start it again to apply it"]);
    expect((await session.request({ method: "GET", path: "/health" })).notes).toEqual([]);

    // From a clean database: arrange, act, save, and the saved scenario passes on its own.
    await session.call("reset");
    const made = await session.call<{ rows: Record<string, unknown>[] }>("make", { table: "polls", rows: { title: "Dogs or cats?" } });
    expect(made.rows).toEqual([{ id: 1, title: "Dogs or cats?" }]);
    const voted = await session.request({ method: "POST", path: "/polls/1/votes", json: { choice: "b" } });
    expect(voted.response?.status).toBe(204);
    expect(await session.call("db", { table: "votes" })).toEqual({ rows: [{ id: 1, poll_id: 1, choice: "b" }] });
    await rm(saved, { force: true });
    const result = await session.call<{ file: string }>("save", { name: "poll-votes" });
    expect(result.file).toBe(saved);
    const yaml = await readFile(saved, "utf8");
    expect(parse(yaml).scenarios[0].steps).toEqual([
      { make: "polls", rows: { title: "Dogs or cats?" } },
      { request: "POST /polls/1/votes", json: { choice: "b" }, expect: { status: 204 } },
      { changes: { polls: { inserted: 1 }, votes: { inserted: 1 } } },
    ]);
    await expect(session.call("save", { name: "poll-votes" })).rejects.toThrow(/already exists.*--force/);
  } finally {
    await session.close();
    await writeFile(version, "export const VERSION = 1;\n");
  }
  try {
    const vitest = path.join(repoRoot, "node_modules/vitest/vitest.mjs");
    // Only this file: mcp.test.ts saves into the same scenarios/ while this runs.
    await promisify(execFile)(process.execPath, [vitest, "run", "--config", path.join(fixture, "vitest.config.ts"), path.relative(fixture, saved)], { cwd: fixture, timeout: 120_000 }).catch((e) => {
      throw new Error(`the saved scenario failed:\n${e.stdout}\n${e.stderr}`);
    });
  } finally {
    await rm(saved, { force: true });
    await rmdir(path.dirname(saved)).catch(() => {});
  }
});

test("control requests without the session's token are refused", { timeout: 120_000 }, async () => {
  const session = await open();
  try {
    const state = await session.call<{ url: string }>("status");
    const res = await fetch(`${state.url}/status`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  } finally {
    await session.close();
  }
});
