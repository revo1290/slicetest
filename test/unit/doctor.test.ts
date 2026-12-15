import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { doctor, formatChecks, type Probes } from "../../src/cli/doctor.js";

const healthy: Probes = {
  containerRuntime: async () => "Docker 27 at localhost",
  database: async () => {},
  command: async () => "atlas version v0.38.0",
  resolvePackage: () => true,
  browser: (name) => ({ executable: `/ms-playwright/${name}/chrome`, installed: true }),
  localPostgres: async () => ({ looked: ["PATH"] }),
  proxy: async () => {},
  systemCertificates: () => [],
  image: async (name) => ({ name, pulled: false }),
  vitest: async () => "5.1.2",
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
    "ok image postgres:19-alpine",
    "ok image redis:7",
    expect.stringMatching(/^ok migrations .*migrations$/),
    "ok atlas CLI (atlas version v0.38.0)",
    expect.stringMatching(/^ok seed .*seed\.sql$/),
    "ok app: node found",
  ]);
  expect(checks[2]!.detail).toBe("runs postgres:19-alpine, redis:7");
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
    vitest: healthy.vitest,
    browser: healthy.browser,
    localPostgres: healthy.localPostgres,
    proxy: healthy.proxy,
    systemCertificates: healthy.systemCertificates,
    image: healthy.image,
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

test("SQL Server: the driver and container packages, and a license the config hasn't accepted", async () => {
  const config = await project("app: { command: ./run.sh }\ndb: { engine: mssql, migrate: { sql: schema.sql } }\n", { "schema.sql": "" });
  const checks = await doctor(config, { ...healthy, resolvePackage: (name) => name !== "mssql" && name !== "@testcontainers/mssqlserver" });
  const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
  expect(byLabel["mssql not installed"]).toMatchObject({ status: "fail", detail: expect.stringContaining("npm i -D mssql") });
  expect(byLabel["@testcontainers/mssqlserver not installed"]).toMatchObject({ status: "fail", detail: expect.stringContaining("npm i -D @testcontainers/mssqlserver") });
  expect(byLabel["SQL Server license not accepted"]).toMatchObject({ status: "fail", detail: expect.stringContaining("db.acceptEula: true") });

  const accepted = await doctor(await project("app: { command: ./run.sh }\ndb: { engine: mssql, acceptEula: true, migrate: { sql: schema.sql } }\n", { "schema.sql": "" }), healthy);
  expect(accepted.filter((c) => c.status === "fail")).toEqual([]);
  expect(accepted.map((c) => c.label)).toEqual(expect.arrayContaining(["mssql installed", "@testcontainers/mssqlserver installed"]));
});

test("a SLICETEST_DATABASE_URL for another engine is left to the projects on it, as the run does", async () => {
  const pg = "postgres://postgres:secret@db:5432/postgres";
  vi.stubEnv("SLICETEST_DATABASE_URL", pg);
  let tried = "";
  const checks = await doctor(await project("app: { command: ./run.sh }\ndb: { engine: mssql, migrate: { sql: schema.sql } }\n", { "schema.sql": "" }), {
    ...healthy,
    database: async (_, url) => {
      tried = url;
    },
  }, { SLICETEST_DATABASE_URL: pg });
  expect(tried).toBe("");
  expect(summary(checks)).toEqual(expect.arrayContaining(["fail SQL Server license not accepted", "ok @testcontainers/mssqlserver installed"]));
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
  expect(summary(checks).slice(2, 4)).toEqual(["ok postgres 16.15 from /usr/lib/postgresql/16/bin (no container runtime)", "warn db.image is postgres:19-alpine, the local PostgreSQL is 16"]);
  expect(checks[2]!.detail).toContain("db.server: local");
  expect(checks[3]!.detail).toContain("install PostgreSQL 19");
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

test("each image is there or pulled; one that can't be pulled points at the runtime's proxy and registry mirrors", async () => {
  const config = await project("app: { command: node server.js }\ndb: { image: postgres:16 }\ncontainers: { cache: { image: redis:7, port: 6379 } }\n");
  const checks = await doctor(config, {
    ...healthy,
    image: async (name) => {
      if (name === "redis:7") throw new Error("Get \"https://registry-1.docker.io/v2/\": dial tcp: i/o timeout\nmore");
      return { name: `registry.example.com/hub/${name}`, pulled: true };
    },
  }, { PATH: path.dirname(process.execPath) });
  const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
  expect(byLabel["image registry.example.com/hub/postgres:16 (postgres:16, through TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX)"]).toMatchObject({ status: "ok", detail: "pulled" });
  expect(byLabel["can't pull image redis:7"]).toMatchObject({
    status: "fail",
    detail: expect.stringMatching(/^Get "https:\/\/registry-1\.docker\.io\/v2\/": dial tcp: i\/o timeout\. The container runtime pulls with its own proxy settings.*TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX/),
  });
});

test("a project without hosts, offline, recordings or network doesn't get network checks", async () => {
  const config = await project("app: { command: node server.js }\ndb: false\n");
  const checks = await doctor(config, healthy, { PATH: path.dirname(process.execPath), HTTPS_PROXY: "http://proxy.corp:8080" });
  expect(checks.some((c) => /proxy|CA certificate/.test(c.label))).toBe(false);
});

test("with intercepted hosts: the upstream proxy from the environment is reached, a recording's upstream is tunnelled to, and the CAs are counted", async () => {
  const dir = path.dirname(await project("app: { command: x }"));
  const { Authority } = await import("../../src/network/x509.js");
  const corp = new Authority("Example Corp Root CA");
  await writeFile(path.join(dir, "corp.pem"), corp.pem);
  const config = await project(
    `app: { command: node server.js }\ndb: false\nstubs: [{ name: gh, hosts: [api.github.com] }, { name: stripe, upstream: https://api.stripe.com/v1 }]\nnetwork: { ca: [${JSON.stringify(path.join(dir, "corp.pem"))}] }\n`,
  );
  const tried: unknown[] = [];
  const checks = await doctor(config, {
    ...healthy,
    proxy: async (server, target, roots) => {
      tried.push({ proxy: server.display, target, trustsCorp: roots.includes(corp.pem) });
    },
  }, { PATH: path.dirname(process.execPath), HTTPS_PROXY: "http://jane:secret@proxy.corp:8080", NO_PROXY: "internal.corp,10.0.0.0/8" });
  expect(tried).toEqual([{ proxy: "http://jane:***@proxy.corp:8080", target: { host: "api.stripe.com", port: 443, scheme: "https" }, trustsCorp: true }]);
  const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
  expect(byLabel["upstream proxy http://jane:***@proxy.corp:8080 (HTTPS_PROXY)"]).toEqual({
    status: "ok",
    label: "upstream proxy http://jane:***@proxy.corp:8080 (HTTPS_PROXY)",
    detail: "CONNECT api.stripe.com:443 went through; reached directly: internal.corp, 10.0.0.0/8",
  });
  expect(byLabel["1 CA certificate(s) trusted besides the public roots"]).toMatchObject({ status: "ok", detail: expect.stringMatching(/^from network\.ca .*corp\.pem \(1\); the app gets them in its trust settings$/) });
  expect(JSON.stringify(checks)).not.toContain("secret");
});

test("network problems are reported: a proxy that refuses, an unreadable network.ca, a CA file in the environment that's gone, a SOCKS proxy", async () => {
  const config = await project("app: { command: node server.js }\ndb: false\noffline: true\nnetwork: { ca: [missing.pem] }\n");
  const checks = await doctor(config, {
    ...healthy,
    proxy: async () => {
      throw new Error("the upstream proxy http://proxy.corp:8080 (HTTPS_PROXY) asks for credentials (407). Put them in the proxy URL");
    },
  }, { PATH: path.dirname(process.execPath), HTTPS_PROXY: "http://proxy.corp:8080", NODE_EXTRA_CA_CERTS: "/nonexistent/corp.pem" });
  const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
  expect(byLabel["network.ca"]).toMatchObject({ status: "fail", detail: expect.stringMatching(/^can't read .*missing\.pem: ENOENT$/) });
  expect(byLabel["upstream proxy http://proxy.corp:8080 (HTTPS_PROXY)"]).toMatchObject({ status: "fail", detail: expect.stringContaining("asks for credentials (407)") });

  const env = await project("app: { command: node server.js }\ndb: false\noffline: true\n");
  const warned = await doctor(env, healthy, { PATH: path.dirname(process.execPath), NODE_EXTRA_CA_CERTS: "/nonexistent/corp.pem", HTTPS_PROXY: "socks5://proxy.corp:1080" });
  const w = Object.fromEntries(warned.map((c) => [c.label, c]));
  expect(w["a CA file in the environment was left out"]).toMatchObject({ status: "warn", detail: "NODE_EXTRA_CA_CERTS=/nonexistent/corp.pem can't be read (ENOENT); left out" });
  expect(w["upstream proxy"]).toMatchObject({ status: "fail", detail: expect.stringContaining("HTTPS_PROXY is socks5://…; slicetest relays through HTTP(S) proxies only") });

  const direct = await project("app: { command: node server.js }\ndb: false\noffline: true\nnetwork: { proxy: false }\n");
  const none = await doctor(direct, healthy, { PATH: path.dirname(process.execPath), HTTPS_PROXY: "http://proxy.corp:8080" });
  expect(none.find((c) => c.label === "no upstream proxy")).toMatchObject({ status: "ok", detail: "network.proxy is false: hosts no stub answers are reached directly" });
});

test("a config that isn't valid YAML fails the config check with the file's path", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-doctor-"));
  const config = path.join(dir, "slicetest.config.yaml");
  await writeFile(config, "app: { command: node app.mjs\n");
  const checks = await doctor(config, healthy, { PATH: path.dirname(process.execPath) });
  const failed = checks.find((c) => c.status === "fail");
  expect(failed?.label).toContain("config");
  expect(failed?.detail).toContain(`${config} is not valid YAML`);
});

const prismaSchema = 'datasource db {\n  provider  = "postgresql"\n  url       = env("DATABASE_URL")\n  directUrl = env("POSTGRES_URL")\n}\n';
// What init wrote before it knew about directUrl: DATABASE_URL for the app, and `extra` where a test adds POSTGRES_URL.
const prismaConfig = ({ app = "", migrate = "" } = {}) => `app: { command: node server.js, env: { DATABASE_URL: '{{db.url}}'${app} } }\ndb: { migrate: { command: npx prisma migrate deploy${migrate} } }\n`;
const PATH = path.dirname(process.execPath);

test("a Prisma schema that reads a variable neither the migration nor the app gets fails, naming where to set it", async () => {
  const config = await project(prismaConfig(), { "prisma/schema.prisma": prismaSchema });
  const checks = await doctor(config, healthy, { PATH });

  expect(checks.filter((c) => c.status !== "ok").map((c) => [c.status, c.label, c.detail])).toEqual([
    ["fail", "prisma migrate doesn't get POSTGRES_URL", 'prisma/schema.prisma reads it (directUrl) and `npx prisma migrate deploy` fails with P1012 without it. Add `POSTGRES_URL: "{{db.url}}"` to db.migrate.env: app.env is not passed to the migration'],
    ["warn", "the app doesn't get POSTGRES_URL", 'prisma/schema.prisma reads it. Add `POSTGRES_URL: "{{db.url}}"` to app.env'],
  ]);
});

test("a Prisma variable set in db.migrate.env, app.env or the environment satisfies the check", async () => {
  const url = "POSTGRES_URL: '{{db.url}}'";
  const both = await project(prismaConfig({ app: `, ${url}`, migrate: `, env: { ${url} }` }), { "prisma/schema.prisma": prismaSchema });
  expect((await doctor(both, healthy, { PATH })).filter((c) => c.status !== "ok")).toEqual([]);

  // In app.env only: the app is fine, the migration still isn't.
  const appOnly = await project(prismaConfig({ app: `, ${url}` }), { "prisma/schema.prisma": prismaSchema });
  expect(summary(await doctor(appOnly, healthy, { PATH })).filter((s) => !s.startsWith("ok"))).toEqual(["fail prisma migrate doesn't get POSTGRES_URL"]);

  const fromEnvironment = await project(prismaConfig(), { "prisma/schema.prisma": prismaSchema });
  expect((await doctor(fromEnvironment, healthy, { PATH, POSTGRES_URL: "postgres://x" })).filter((c) => c.status !== "ok")).toEqual([]);
});

test("with browser in the config, Playwright and its browser are checked; without it, neither is", async () => {
  const sqlite = "app: { command: node server.js }\ndb: { engine: sqlite }\n";
  const browserChecks = (checks: Awaited<ReturnType<typeof doctor>>) => checks.filter((c) => /playwright|browser/.test(c.label));
  expect(browserChecks(await doctor(await project(sqlite), healthy, { PATH: path.dirname(process.execPath) }))).toEqual([]);
  const config = await project(`${sqlite}browser: { name: firefox }\n`);
  expect(browserChecks(await doctor(config, healthy, {}))).toEqual([{ status: "ok", label: "browser firefox", detail: "/ms-playwright/firefox/chrome" }]);
  expect(browserChecks(await doctor(config, { ...healthy, browser: (name) => ({ executable: `/ms-playwright/${name}`, installed: false }) }, {}))).toEqual([
    { status: "fail", label: "browser firefox not installed", detail: "Playwright looks for it at /ms-playwright/firefox: npx playwright install firefox" },
  ]);
  expect(browserChecks(await doctor(config, { ...healthy, resolvePackage: (pkg) => pkg !== "playwright" }, {}))).toEqual([
    { status: "fail", label: "playwright not installed", detail: "browser is set, and page needs it: npm i -D playwright, then npx playwright install firefox" },
  ]);
});

test.each<[string, Probes["vitest"], "fail" | "warn", RegExp]>([
  ["2.1.9", async () => "2.1.9", "fail", /needs Vitest 4\.1\.12 or later/],
  ["4.1.8", async () => "4.1.8", "warn", /tested with/],
  [
    "one that doesn't load",
    async () => {
      throw new Error("slicetest: Vitest 5.1.2 didn't load: update Vite");
    },
    "fail",
    /update Vite/,
  ],
])("Vitest %s is reported before a run would meet it", async (_, vitest, status, hint) => {
  const checks = await doctor(await project("app:\n  command: node server.js\ndb: false\n"), { ...healthy, vitest });

  const check = checks.find((c) => c.label.startsWith("Vitest"));
  expect(check).toMatchObject({ status });
  expect(check!.detail).toMatch(hint);
});
