import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { findPostgres, imageMajor, postgresDirs, serverUser, startLocalPostgres, type PostgresInstall } from "../../src/database/drivers/local-postgres.js";
import { alive } from "../support/processes.js";
import { runFailingFixture } from "../support/run-fixture.js";
import { fixtures } from "../support/paths.js";

test("reads the major version from the image tag", () => {
  expect(imageMajor("postgres:17-alpine")).toBe(17);
  expect(imageMajor("postgres:16.4")).toBe(16);
  expect(imageMajor("docker.io/library/postgres:15")).toBe(15);
  expect(imageMajor("pgvector/pgvector:pg16")).toBe(16);
  expect(imageMajor("postgis/postgis:16-3.4")).toBe(16);
  expect(imageMajor("postgres")).toBeUndefined();
  expect(imageMajor("postgres:latest")).toBeUndefined();
  expect(imageMajor("localhost:5000/postgres")).toBeUndefined();
});

test("looks on PATH, then where package managers and installers put PostgreSQL", () => {
  const listings: Record<string, string[]> = {
    "/usr/lib/postgresql": ["15", "16"],
    "/opt/homebrew/opt": ["postgresql@16", "postgresql@17", "redis"],
    "C:\\Program Files\\PostgreSQL": ["17"],
  };
  const list = (dir: string) => listings[dir];
  expect(postgresDirs({ PATH: "/usr/bin:/bin" }, "linux", list, "/usr/lib/postgresql/14/bin")).toEqual([
    "/usr/bin",
    "/bin",
    "/usr/lib/postgresql/14/bin",
    "/usr/lib/postgresql/15/bin",
    "/usr/lib/postgresql/16/bin",
  ]);
  expect(postgresDirs({ PATH: "/usr/bin" }, "darwin", list)).toEqual(["/usr/bin", "/opt/homebrew/opt/postgresql@16/bin", "/opt/homebrew/opt/postgresql@17/bin"]);
  expect(postgresDirs({ Path: "C:\\Windows", ProgramFiles: "C:\\Program Files" }, "win32", list)).toEqual(["C:\\Windows", "C:\\Program Files\\PostgreSQL\\17\\bin"]);
});

test("prefers the image's major version, else the newest", async () => {
  const versions: Record<string, string> = { "/a": "postgres (PostgreSQL) 15.8", "/b": "postgres (PostgreSQL) 17.2 (Homebrew)", "/c": "postgres (PostgreSQL) 16.15 (Ubuntu 16.15-1.pgdg24.04+1)" };
  const deps = { dirs: () => ["/a", "/x", "/b", "/c", "/b"], hasBinaries: (d: string) => d in versions, version: async (d: string) => versions[d]! };
  expect(await findPostgres(16, deps)).toEqual({ bin: "/c", version: "16.15", major: 16 });
  expect(await findPostgres(undefined, deps)).toEqual({ bin: "/b", version: "17.2", major: 17 });
  expect(await findPostgres(14, deps)).toEqual({ bin: "/b", version: "17.2", major: 17 });
  expect(await findPostgres(16, { ...deps, dirs: () => ["/x"] })).toBeUndefined();
});

test("runs the server as an unprivileged user when slicetest runs as root", () => {
  const users: Record<string, { uid: number; gid: number }> = { postgres: { uid: 102, gid: 104 }, nobody: { uid: 65534, gid: 65534 } };
  expect(serverUser(1000, (n) => users[n])).toBeUndefined();
  expect(serverUser(0, (n) => users[n])).toEqual({ name: "postgres", uid: 102, gid: 104 });
  expect(serverUser(0, (n) => (n === "nobody" ? users[n] : undefined))).toEqual({ name: "nobody", uid: 65534, gid: 65534 });
  expect(() => serverUser(0, () => undefined)).toThrow(/PostgreSQL refuses to run as root.*neither a "postgres" nor a "nobody" user/);
});

// CI runners have PostgreSQL installed (Ubuntu: /usr/lib/postgresql/*/bin, Windows: Program Files); there it must be found.
const install = await findPostgres();
const local = test.skipIf(!install && !process.env.CI);

async function query(url: string, sql: string) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

async function postmasterPid(dir: string) {
  return Number((await readFile(path.join(dir, "data", "postmaster.pid"), "utf8")).split(/\r?\n/)[0]);
}

async function gone(pid: number) {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !alive(pid);
}

local("starts a throwaway server that skips the disk, and removes it when stopped", async () => {
  const server = await startLocalPostgres(install as PostgresInstall, false);
  try {
    expect(server.url).toMatch(/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/postgres$/);
    const [settings] = await query(server.url, "SELECT current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS sc, current_setting('full_page_writes') AS fpw, current_setting('server_version_num')::int / 10000 AS major");
    expect(settings).toEqual({ fsync: "off", sc: "off", fpw: "off", major: install!.major });
    expect(await query(server.url, "SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).toEqual([{ rolsuper: true }]);
  } finally {
    const pid = await postmasterPid(server.dir);
    await server.stop();
    expect(await gone(pid)).toBe(true);
    expect(existsSync(server.dir)).toBe(false);
  }
}, 120_000);

local("with reuse, keeps the cluster and its databases running for the next run", async () => {
  const first = await startLocalPostgres(install as PostgresInstall, true);
  const name = `slicetest_reuse_${Date.now()}`;
  try {
    await query(first.url, `CREATE DATABASE ${name}`);
    await first.stop();
    const second = await startLocalPostgres(install as PostgresInstall, true);
    expect(second.url).toBe(first.url);
    expect(second.dir).toBe(first.dir);
    expect(await query(second.url, `SELECT datname FROM pg_database WHERE datname = '${name}'`)).toEqual([{ datname: name }]);
  } finally {
    await query(first.url, `DROP DATABASE IF EXISTS ${name}`);
  }
}, 120_000);

local("a server isn't left running when the run is killed without running its handlers", async () => {
  const log = path.join(fixtures, "local-db-kill/server.log");
  await rm(log, { force: true });
  // This run starts its own server, which SLICETEST_DATABASE_URL (a CI job's, or a developer's) would replace.
  await runFailingFixture("local-db-kill", { SLICETEST_DATABASE_URL: "" });
  const [pid, dir] = (await readFile(log, "utf8")).trim().split(/\r?\n/);
  expect(await gone(Number(pid)), `postgres ${pid} still running after the run was killed`).toBe(true);
  for (let i = 0; i < 50 && existsSync(dir!); i++) await new Promise((r) => setTimeout(r, 100));
  expect(existsSync(dir!), `${dir} was left behind`).toBe(false);
}, 120_000);
