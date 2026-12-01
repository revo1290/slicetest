import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { doctor, formatChecks, type Probes } from "../src/doctor.js";

const healthy: Probes = {
  containerRuntime: async () => "Docker 27 at localhost",
  database: async () => {},
  command: async () => "atlas version v0.38.0",
  resolvePackage: () => true,
  localPostgres: async () => ({ looked: ["PATH"] }),
};
const noRuntime = async () => {
  throw new Error("Could not find a working container runtime strategy");
};
const pg16 = async () => ({ install: { bin: "/usr/lib/postgresql/16/bin", version: "16.15", major: 16 }, looked: ["PATH", "/usr/lib/postgresql/*/bin"] });

async function project(config: string, files: Record<string, string> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-doctor-"));
  for (const [name, content] of Object.entries({ "slicetest.config.yaml": config, ...files })) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return path.join(dir, "slicetest.config.yaml");
}

// A CI job may set these, which the config picks up; these tests choose their own.
beforeEach(() => {
  vi.stubEnv("SLICETEST_DATABASE_URL", "");
  vi.stubEnv("SLICETEST_DB_SERVER", "");
  return () => vi.unstubAllEnvs();
});

const summary = (checks: Awaited<ReturnType<typeof doctor>>) => checks.map((c) => `${c.status} ${c.label}`);

test("a complete project passes, listing what it checked", async () => {
  const config = await project(
    "app: { command: node server.js }\ndb: { migrate: { atlas: { dir: migrations } }, seed: seed.sql }\ncontainers: { cache: { image: redis:7, port: 6379 } }\n",
    { "migrations/1.sql": "", "seed.sql": "" },
  );
  const checks = await doctor(config, healthy, { PATH: path.dirname(process.execPath) });
  expect(summary(checks)).toEqual([
    expect.stringMatching(/^ok Node\.js /),
    expect.stringMatching(/^ok config .*slicetest\.config\.yaml$/),
    "ok container runtime: Docker 27 at localhost",
    expect.stringMatching(/^ok migrations .*migrations$/),
    "ok atlas CLI (atlas version v0.38.0)",
    expect.stringMatching(/^ok seed .*seed\.sql$/),
    "ok app: node found",
  ]);
  expect(checks[2]!.detail).toBe("runs postgres:17-alpine, redis:7");
  expect(formatChecks(checks)).toMatch(/Ready to run\.\n$/);
});

test("problems come with what to do about them", async () => {
  const config = await project(
    "app: { command: nosuchprogram serve }\ndb: { engine: mysql, migrate: { atlas: { dir: migrations } }, seed: seed.sql }\nopenapi: openapi.yaml\nstubs: [{ name: gh, upstream: https://api.github.com }]\n",
    { "openapi.yaml": "openapi: 3.1.0\ninfo: { title: x, version: '1' }\npaths: {}\n" },
  );
  const checks = await doctor(config, {
    containerRuntime: async () => {
      throw new Error("Could not find a working container runtime strategy");
    },
    database: async () => {},
    command: async () => {
      throw new Error("ENOENT");
    },
    resolvePackage: (name) => name !== "mysql2",
    localPostgres: healthy.localPostgres,
  }, { PATH: "" });
  const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
  expect(byLabel["no container runtime"]).toMatchObject({ status: "fail", detail: expect.stringContaining("SLICETEST_DATABASE_URL") });
  expect(byLabel["mysql2 not installed"]).toMatchObject({ status: "fail", detail: expect.stringContaining("npm i -D mysql2") });
  expect(byLabel["atlas CLI not found"]?.status).toBe("fail");
  expect(checks.find((c) => c.label.startsWith("migrations"))).toMatchObject({ status: "fail", label: expect.stringMatching(/not found$/) });
  expect(checks.find((c) => c.label.startsWith("seed"))?.status).toBe("fail");
  expect(byLabel["app: nosuchprogram not found on PATH"]?.status).toBe("warn");
  expect(checks.find((c) => c.label.startsWith("stub gh: no recordings yet"))).toMatchObject({ status: "warn", detail: expect.stringContaining("SLICETEST_RECORD=gh") });
  expect(checks.find((c) => c.label.startsWith("app OpenAPI"))?.status).toBe("ok");
  expect(formatChecks(checks)).toMatch(/5 problem\(s\) to fix before running\.\n$/);
});

test("an invalid config stops there, with the validation message", async () => {
  const checks = await doctor(await project("app: {}\n"), healthy);
  expect(checks.at(-1)).toMatchObject({ status: "fail", detail: expect.stringContaining("app.command is required") });
});

test("a database server given by URL is connected to instead of looking for a container runtime", async () => {
  let tried = "";
  vi.stubEnv("SLICETEST_DATABASE_URL", "postgres://postgres:secret@db:5432/postgres");
  const checks = await doctor(await project("app: { command: ./run.sh }\ndb: { migrate: { sql: schema.sql } }\n", { "schema.sql": "" }), {
    ...healthy,
    database: async (_, url) => {
      tried = url;
      throw new Error("password authentication failed");
    },
  }, { SLICETEST_DATABASE_URL: "postgres://postgres:secret@db:5432/postgres" });
  expect(tried).toBe("postgres://postgres:secret@db:5432/postgres");
  expect(checks.find((c) => c.label.startsWith("postgres at"))).toMatchObject({
    status: "fail",
    label: "postgres at postgres://postgres:***@db:5432/postgres",
    detail: expect.stringContaining("password authentication failed"),
  });
  expect(checks.some((c) => c.label.includes("container runtime"))).toBe(false);
});

test("without a config only the machine is checked", async () => {
  const checks = await doctor(undefined, healthy);
  expect(summary(checks).slice(1)).toEqual(["warn no slicetest.config.yaml", "ok container runtime: Docker 27 at localhost"]);
});

test("a YAML or JSON seed is read, and one that isn't rows per table fails with what is wrong", async () => {
  const config = await project("app: { command: node server.js }\ndb: { migrate: { sql: schema.sql }, seed: [ok.yaml, bad.json, broken.yaml] }\n", {
    "schema.sql": "",
    "ok.yaml": "plans: [{ id: 1 }]\n",
    "bad.json": '{ "plans": { "id": 1 } }',
    "broken.yaml": "plans: [\n",
  });
  const checks = await doctor(config, healthy);
  const seeds = checks.filter((c) => c.label.startsWith("seed"));
  expect(seeds.map((c) => c.status)).toEqual(["ok", "fail", "fail"]);
  expect(seeds[1]!.detail).toContain('"plans" must be a list of rows');
  expect(seeds[2]!.label).toMatch(/broken\.yaml isn't valid/);
});

test("a command given by a relative path is looked for next to the app, not on PATH", async () => {
  const found = await project("app: { command: bin/rails server, cwd: backend }\ndb: false\n", { "backend/bin/rails": "" });
  expect(summary(await doctor(found, healthy, { PATH: "" }))).toContain("ok app: bin/rails found");

  const missing = await project("app: { command: ./gradlew bootRun }\ndb: false\n");
  const checks = await doctor(missing, healthy, { PATH: "" });
  expect(summary(checks)).toContain("warn app: ./gradlew not found");
  expect(checks.find((c) => c.label === "app: ./gradlew not found")?.detail).toContain("relative to");
});

test("without a container runtime, an installed PostgreSQL is used, with a warning when its version differs from db.image", async () => {
  const config = await project("app: { command: node server.js }\n");
  const checks = await doctor(config, { ...healthy, containerRuntime: noRuntime, localPostgres: pg16 }, { PATH: path.dirname(process.execPath) });
  expect(summary(checks).slice(2, 4)).toEqual(["ok postgres 16.15 from /usr/lib/postgresql/16/bin (no container runtime)", "warn db.image is postgres:17-alpine, the local PostgreSQL is 16"]);
  expect(checks[2]!.detail).toContain("db.server: local");
  expect(checks[3]!.detail).toContain("install PostgreSQL 17");
  expect(formatChecks(checks)).toMatch(/Ready to run, with 2 warning\(s\)\.\n$/);
});

test("with neither a container runtime nor PostgreSQL installed, every way to get a database is listed", async () => {
  const checks = await doctor(await project("app: { command: node server.js }\n"), { ...healthy, containerRuntime: noRuntime }, { PATH: path.dirname(process.execPath) });
  const failed = checks.find((c) => c.status === "fail")!;
  expect(failed.label).toBe("no database server");
  expect(failed.detail).toContain("no container runtime (Could not find a working container runtime strategy)");
  expect(failed.detail).toContain("no PostgreSQL installed (looked on PATH)");
  expect(failed.detail).toMatch(/Start Docker or a Podman machine.*install PostgreSQL.*SLICETEST_DATABASE_URL \/ db\.url/);
});

test("db.server: local checks only the installed PostgreSQL; containers still need a runtime", async () => {
  let probed = 0;
  const containerRuntime = async () => {
    probed++;
    return noRuntime();
  };
  const local = await doctor(await project("app: { command: node server.js }\ndb: { server: local, image: 'postgres:16' }\n"), { ...healthy, containerRuntime, localPostgres: async () => ({ ...(await pg16()), install: { ...(await pg16()).install, user: "postgres" } }) }, { PATH: path.dirname(process.execPath) });
  expect(probed).toBe(0);
  expect(local[2]).toEqual({ status: "ok", label: "postgres 16.15 from /usr/lib/postgresql/16/bin", detail: "runs as user postgres: PostgreSQL refuses to run as root" });
  expect(local.filter((c) => c.status !== "ok").map((c) => c.label)).toEqual(["db.migrate not set"]);

  const withContainers = await doctor(await project("app: { command: node server.js }\ndb: { image: 'postgres:16' }\ncontainers: { cache: { image: redis:7, port: 6379 } }\n"), { ...healthy, containerRuntime, localPostgres: pg16 }, { PATH: path.dirname(process.execPath) });
  expect(summary(withContainers).slice(2, 4)).toEqual(["ok postgres 16.15 from /usr/lib/postgresql/16/bin (no container runtime)", "fail no container runtime"]);
  expect(withContainers[3]!.detail).toContain("runs redis:7");
});

test("an image with extensions warns that the installed PostgreSQL may lack them", async () => {
  const checks = await doctor(await project("app: { command: node server.js }\ndb: { image: 'pgvector/pgvector:pg16' }\n"), { ...healthy, containerRuntime: noRuntime, localPostgres: pg16 }, { PATH: path.dirname(process.execPath) });
  expect(checks.find((c) => c.status === "warn")).toMatchObject({ label: "db.image is pgvector/pgvector:pg16, not the postgres image", detail: expect.stringContaining("extensions") });
});

test("a failure to look for PostgreSQL (root with no unprivileged user) says why", async () => {
  const checks = await doctor(await project("app: { command: node server.js }\ndb: { server: local }\n"), { ...healthy, localPostgres: async () => { throw new Error('slicetest: PostgreSQL refuses to run as root, and there is neither a "postgres" nor a "nobody" user to run it as'); } }, { PATH: path.dirname(process.execPath) });
  expect(checks[2]).toMatchObject({ status: "fail", label: "can't start PostgreSQL", detail: expect.stringContaining("refuses to run as root") });
});
