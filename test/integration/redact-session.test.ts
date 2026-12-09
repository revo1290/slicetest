import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { control, serveSession, waitForSession } from "../../src/session/session-cli.js";
import { formatReport, type RequestReport } from "../../src/reporting/session-report.js";
import { loadConfigFile } from "../../src/runner/vitest-plugin.js";
import { runFixture } from "../support/run-fixture.js";
import { fixtures } from "../support/paths.js";

const fixture = path.join(fixtures, "redact");
const config = path.join(fixture, "slicetest.config.yaml");
const saved = path.join(fixture, "saved/login.scenario.yaml");

let dir = "";
let state = { url: "", token: "" };
let served: Promise<unknown>;

beforeAll(async () => {
  await rm(path.dirname(saved), { recursive: true, force: true });
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-redact-session-"));
  const setup = { stateFile: path.join(dir, "ready.json"), token: randomBytes(16).toString("hex"), configFile: config };
  served = serveSession(config, loadConfigFile(fixture, "slicetest.config.yaml"), setup);
  const ready = await waitForSession(setup.stateFile, served);
  state = { url: ready.url, token: setup.token };
}, 120_000);

afterAll(async () => {
  await control(state, "stop").catch(() => {});
  await served;
  await rm(dir, { recursive: true, force: true });
  await rm(path.dirname(saved), { recursive: true, force: true });
});

// One test: the replay needs the file the session saves.
test("a session never answers with a secret, uses one without showing it, and saves a scenario without it that replays", { timeout: 320_000 }, async () => {
  await control(state, "stub", { name: "slack", method: "POST", path: "/hook", body: { ok: true } });
  const login = await control<RequestReport>(state, "request", { method: "POST", path: "/login", json: { email: "ann@example.test", password: "pw-typed" } });
  expect(login.response?.status).toBe(200);
  expect(login.response?.json).toEqual({ id: 1, access_token: "[redacted]" });
  expect(JSON.stringify(login)).not.toMatch(/S3CRET|pw-typed/);
  expect(formatReport(login)).toContain("login ann@example.test password=[redacted] token=[redacted]");

  const me = await control<RequestReport>(state, "request", { method: "GET", path: "/me", headers: { authorization: "Bearer {{last.json.access_token}}" } });
  expect(me.response?.status).toBe(200);

  await expect(control(state, "request", { method: "GET", path: "/me", headers: { authorization: "{{last.json.nope}}" } })).rejects.toThrow(/no earlier response has json\.nope/);

  const rows = await control(state, "db", { table: "users" });
  const queried = await control(state, "db", { sql: "select api_token, ssn from users" });
  const made = await control(state, "make", { table: "users", rows: { email: "b@example.test", ssn: "S3CRET-made" } });
  expect(JSON.stringify([rows, queried, made])).not.toContain("S3CRET");

  const result = await control<{ summary: { secrets?: string[] } }>(state, "save", { name: "login", out: path.relative(fixture, saved) });
  const yaml = await readFile(saved, "utf8");
  // The app-issued value is captured. Typed values come from the replay environment.
  expect(yaml).not.toContain("S3CRET-issued");
  expect(yaml).not.toContain("S3CRET-client");
  expect(yaml).toContain("Bearer {{access_token}}");
  expect(yaml).toMatch(/access_token:\s+\$type: string/);
  expect(yaml).not.toMatch(/pw-typed|S3CRET-made/);
  expect(yaml).toMatch(/password: ['"]?\{\{env\.SLICETEST_REPLAY_SECRET_1\}\}/);
  expect(result.summary.secrets).toEqual([
    "step 2: json.password → SLICETEST_REPLAY_SECRET_1",
    "step 4: rows.ssn → SLICETEST_REPLAY_SECRET_2",
  ]);

  const run = await runFixture("redact/saved-run", {
    args: ["saved/"],
    env: { SLICETEST_REPLAY_SECRET_1: "pw-typed", SLICETEST_REPLAY_SECRET_2: "S3CRET-made" },
  });
  expect([...run.tests.values()].map((t) => t.status)).toEqual(["passed"]);
});
