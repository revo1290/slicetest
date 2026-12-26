import path from "node:path";
import { expect, test } from "vitest";
import { resolveOptions, type SlicetestOptions } from "../../src/config/config.js";

const valid: SlicetestOptions = { app: { command: "node app.js" } };

test("fills in defaults", () => {
  expect(resolveOptions(valid, "/root")).toMatchObject({
    root: "/root",
    app: { command: "node app.js", ready: { path: "/" } },
    db: { image: "postgres:19-alpine", schemas: ["public"], keep: [] },
    stubs: [],
  });
});

test.each([
  [{ app: { command: " " } }, "app.command is required"],
  [{ app: { command: "x", ready: {} } }, "app.ready must be { path }, { log } or { grpc: true }"],
  [{ app: { command: "x", ready: { path: "health" } } }, 'must start with "/"'],
  // Values of the wrong type are reported by key, not as the TypeError of the code that used them.
  [{ app: { command: "x", ready: { path: 3 } } }, 'app.ready.path must start with "/", got 3'],
  [{ ...valid, services: { worker: { command: "x", ready: { path: null } } } }, 'services.worker.ready.path must start with "/", got null'],
  [{ ...valid, stubs: 5 }, "stubs must be a list of stub names or { name, openapi, grpc, … }, got 5"],
  [{ ...valid, stubs: true }, "stubs must be a list of stub names or { name, openapi, grpc, … }, got true"],
  [{ ...valid, stubs: { slack: {} } }, 'stubs must be a list of stub names or { name, openapi, grpc, … }, got {"slack":{}}'],
  [{ ...valid, services: "worker" }, 'services maps names to processes, e.g. { worker: { command: "node worker.js" } }, got "worker"'],
  [{ ...valid, services: [{ command: "x" }] }, "services maps names to processes"],
  [{ ...valid, containers: "redis" }, 'containers maps names to images, e.g. { cache: { image: "redis:8-alpine", port: 6379 } }, got "redis"'],
  [{ app: { command: "x", build: "" } }, 'app.build must be a command, e.g. "npm run build"'],
  [{ ...valid, services: { worker: { command: "x", build: ["make"] } } }, "services.worker.build must be a command"],
  [{ ...valid, db: { migrate: { sql: "a.sql", command: "make migrate" } } }, "exactly one of atlas / sql / command, got sql, command"],
  [{ ...valid, stubs: ["slack.hook"] }, 'stub name "slack.hook"'],
  [{ ...valid, stubs: ["a", "a"] }, 'stub "a" is declared twice'],
  [{ ...valid, stubs: [{ name: "mail", autoReply: true }] }, 'stub "mail": autoReply needs an openapi spec'],
  [{ ...valid, stubs: [{ name: "gh", hosts: "api.github.com" }] }, 'stub "gh": hosts must be a list'],
  [{ ...valid, offline: "yes" }, 'offline must be true or false, got "yes"'],
  [{ ...valid, stubs: [{ name: "gh", hosts: ["https://api.github.com"] }] }, 'no scheme, port or path; got "https://api.github.com"'],
  [{ ...valid, stubs: [{ name: "gh", hosts: ["localhost"] }] }, "localhost can't be intercepted; point the app at {{stub.gh}} instead"],
  [{ ...valid, stubs: [{ name: "a", hosts: ["x.test"] }, { name: "b", hosts: ["X.test"] }] }, 'host X.test is intercepted by both stub "a" and stub "b"'],
  [{ ...valid, containers: { cache: { port: 6379 } } }, "containers.cache.image is required"],
  [{ ...valid, containers: { cache: { image: "redis", port: "6379" } } }, "containers.cache.port must be the port"],
  [{ ...valid, containers: { cache: { image: "redis", port: 6379, reset: "redis-cli FLUSHALL" } } }, "containers.cache.reset must be a list of strings"],
  [{ ...valid, containers: { "a.b": { image: "redis", port: 6379 } } }, 'container name "a.b"'],
  [{ ...valid, auth: { issuer: "x" } }, "unknown key auth.issuer (expected audience, claims)"],
  [{ ...valid, auth: { claims: ["admin"] } }, "auth.claims must be a mapping"],
  [{ ...valid, db: { engine: "sqlite", queries: true } }, "db.queries needs a database server"],
  [{ ...valid, db: { engine: "oracle" } }, 'db.engine must be "postgres", "mysql", "mssql" or "sqlite", got "oracle"'],
  [{ ...valid, db: { engine: "mssql", queries: true } }, "db.queries reads the Postgres and MySQL protocols; SQL Server's (TDS) isn't read yet. Remove db.queries"],
  [{ ...valid, db: { engine: "mssql", server: "local" } }, 'db.server "local" starts PostgreSQL from its installed binaries; for mssql, use a container or db.url'],
  [{ ...valid, db: { engine: "mssql", neon: true } }, "db.neon is Neon's protocol for Postgres; it doesn't apply to mssql"],
  [{ ...valid, db: { engine: "mssql", acceptEula: "yes" } }, 'db.acceptEula must be true or false, got "yes"'],
  [{ ...valid, db: { engine: "mysql", acceptEula: true } }, "db.acceptEula is for the SQL Server container (db.engine: mssql); it doesn't apply to mysql"],
  [{ ...valid, db: { server: "docker" } }, 'db.server must be "auto", "container" or "local", got "docker"'],
  [{ ...valid, db: { server: "local", url: "postgres://x/y" } }, "db.server doesn't apply with db.url: slicetest starts no server then"],
  [{ ...valid, db: { engine: "sqlite", server: "local" } }, "db.server doesn't apply to sqlite"],
  [{ ...valid, db: { engine: "mysql", server: "local" } }, 'db.server "local" starts PostgreSQL from its installed binaries; for mysql, use a container or db.url'],
  [{ ...valid, stub: ["slack"] }, 'unknown key stub; did you mean "stubs"?'],
  [{ ...valid, strictstubs: true }, 'unknown key strictstubs; did you mean "strictStubs"?'],
  [{ ...valid, servers: {} }, 'unknown key servers; did you mean "services"?'],
  [{ ...valid, database: {} }, "unknown key database (expected app, db, stubs, openapi, http, grpc, services, containers, mail, offline, redact, network, strictStubs, workers, timeout, auth, browser, include)"],
  [{ app: { command: "x", readytimeout: 5 } }, 'unknown key app.readytimeout; did you mean "readyTimeout"?'],
  [{ ...valid, db: { migrations: { sql: "a.sql" } } }, 'unknown key db.migrations; did you mean "migrate"?'],
  [{ ...valid, stubs: [{ name: "gh", host: ["api.github.com"] }] }, 'unknown key stubs.gh.host; did you mean "hosts"?'],
  [{ ...valid, services: { worker: { command: "x", enviroment: {} } } }, "unknown key services.worker.enviroment"],
  [{ ...valid, containers: { cache: { image: "redis", port: 6379, ports: [1] } } }, 'unknown key containers.cache.ports; did you mean "port"?'],
  [{ ...valid, browser: "chromium" }, 'browser must be { url, name, headless, screenshots }, got "chromium"'],
  [{ ...valid, browser: { baseUrl: "http://x" } }, "unknown key browser.baseUrl"],
  [{ ...valid, browser: { url: "/web" } }, 'browser.url must be an http(s) URL or a placeholder such as "{{service.web}}", got "/web"'],
  [{ ...valid, browser: { name: "chrome" } }, 'browser.name must be "chromium", "firefox" or "webkit", got "chrome"'],
  [{ ...valid, browser: { headless: "no" } }, 'browser.headless must be true or false, got "no"'],
  [{ ...valid, browser: { screenshots: true } }, "browser.screenshots must be a directory or false, got true"],
  [{ app: { command: "x", readyTimeout: "30s" } }, 'app.readyTimeout must be a positive number of milliseconds, got "30s"'],
  [{ ...valid, services: { worker: { command: "x", readyTimeout: 0 } } }, "services.worker.readyTimeout must be a positive number of milliseconds, got 0"],
  [{ ...valid, http: { timeout: "5s" } }, 'http.timeout must be a positive number of milliseconds, got "5s"'],
  [{ ...valid, http: { headers: { accept: 1 } } }, "http.headers maps header names to strings"],
  [{ ...valid, http: { follow: "yes" } }, 'http.follow must be true or false, got "yes"'],
  [{ ...valid, http: { timout: 5 } }, 'unknown key http.timout; did you mean "timeout"?'],
  [{ app: { command: "x", ready: { grpc: "yes" } } }, "app.ready.grpc must be true"],
  [{ app: { command: "x", ready: { path: "/health", timeot: 5 } } }, "unknown key app.ready.timeot (expected path)"],
  [{ app: { command: "x", ready: { path: "/health", "": 1 } } }, "unknown key app.ready. (expected path)"],
  [{ app: { command: "x", ready: { path: "/health", timeout: 180000 } } }, 'unknown key app.ready.timeout; did you mean "app.readyTimeout"?'],
  [{ app: { command: "x", ready: { path: "/health", log: "listening" } } }, "app.ready takes one of path, log or grpc, got path, log"],
  [{ ...valid, services: { worker: { command: "x", ready: { log: "up", timeout: 5 } } } }, 'unknown key services.worker.ready.timeout; did you mean "services.worker.readyTimeout"?'],
  [{ ...valid, openapi: { spec: "openapi.yaml", mincoverage: 80 } }, 'unknown key openapi.mincoverage; did you mean "minCoverage"?'],
  [{ ...valid, db: { migrate: { sql: "schema.sql", input: ["db"] } } }, "unknown key db.migrate.input (expected sql)"],
  [{ ...valid, db: { migrate: { sql: "schema.sql", inputs: ["db"] } } }, "db.migrate.inputs is for a migration `command`; atlas and sql are cached by their own files"],
  [{ ...valid, db: { migrate: { command: "make migrate", input: ["db"] } } }, 'unknown key db.migrate.input; did you mean "inputs"?'],
  [{ ...valid, db: { migrate: { atlas: { dir: "file://migrations", revisions: "x" } } } }, "unknown key db.migrate.atlas.revisions (expected dir)"],
  [{ ...valid, db: { migrate: { atlas: "file://migrations" } } }, 'db.migrate.atlas must be { dir }, e.g. { dir: "file://migrations" }, got "file://migrations"'],
  [{ ...valid, db: { migrate: { sql: ["a.sql"] } } }, 'db.migrate.sql must be a SQL file or a directory of them, got ["a.sql"]'],
  [{ ...valid, containers: { cache: { image: "redis", port: 6379, ready: "Ready" } } }, 'containers.cache.ready must be { log }, e.g. { log: "Ready to accept connections" }, got "Ready"'],
  [{ ...valid, containers: { cache: { image: "redis", port: 6379, ready: { path: "/" } } } }, "unknown key containers.cache.ready.path (expected log)"],
  [{ ...valid, grpc: "orders.proto" }, 'grpc must be { proto, include }, e.g. { proto: "protos/billing/v1/billing.proto" }'],
  [{ ...valid, grpc: { proto: [] } }, "grpc.proto must be a .proto file or a list of them, got []"],
  [{ ...valid, grpc: { proto: "a.proto", include: "protos" } }, 'grpc.include must be a list of directories, e.g. ["protos"], got "protos"'],
  [{ ...valid, grpc: { proto: "a.proto", separatePort: "yes" } }, 'grpc.separatePort must be true or false, got "yes"'],
  [{ ...valid, openapi: { spec: "openapi.yaml", report: "all" } }, 'openapi.report must be "summary" or "full", got "all"'],
  [{ ...valid, grpc: { proto: "a.proto", minCoverage: 120 } }, "grpc.minCoverage must be a percentage between 0 and 100"],
  [{ ...valid, grpc: { protos: "a.proto" } }, 'unknown key grpc.protos; did you mean "proto"?'],
  [{ ...valid, stubs: [{ name: "billing", grpc: { proto: "b.proto", includes: [] } }] }, 'unknown key stubs.billing.grpc.includes; did you mean "include"?'],
  [{ ...valid, stubs: [{ name: "billing", grpc: {} }] }, "stubs.billing.grpc.proto must be a .proto file or a list of them"],
  [{ ...valid, stubs: [{ name: "billing", grpc: { proto: "b.proto" }, openapi: "b.yaml" }] }, 'stub "billing": a stub is either gRPC (grpc) or HTTP (openapi), not both'],
  [{ ...valid, network: "http://proxy:8080" }, 'network must be { proxy, noProxy, ca }, got "http://proxy:8080"'],
  [{ ...valid, network: { proxies: "http://proxy:8080" } }, 'unknown key network.proxies; did you mean "proxy"?'],
  [{ ...valid, network: { proxy: "socks5://proxy:1080" } }, 'network.proxy must be an http(s) URL such as http://proxy.example.com:8080 (credentials as http://user:password@host:port), or false to connect directly; got "socks5://proxy:1080"'],
  [{ ...valid, network: { proxy: "proxy.corp:8080" } }, 'network.proxy must be an http(s) URL'],
  [{ ...valid, network: { proxy: "ftp://jane:secret@proxy" } }, 'got "ftp://jane:***@proxy"'],
  [{ ...valid, network: { proxy: "ftp://jane:p@ss@proxy" } }, 'got "ftp://jane:***@proxy"'],
  [{ ...valid, network: { proxy: true } }, "network.proxy must be an http(s) URL"],
  [{ ...valid, network: { noProxy: "internal.corp" } }, 'network.noProxy must be a list of hosts, domains or CIDR ranges, e.g. [internal.example.com, .corp.example.com, 10.0.0.0/8], got "internal.corp"'],
  [{ ...valid, network: { ca: "certs/corp.pem" } }, 'network.ca must be a list of CA certificate files (PEM or DER), e.g. [certs/corp-root.pem], got "certs/corp.pem"'],
])("rejects %j", (opts, message) => {
  expect(() => resolveOptions(opts as SlicetestOptions, "/")).toThrow(message);
});

test("reuses the container by default, except in CI or with an existing server", () => {
  const saved = { CI: process.env.CI, SLICETEST_DATABASE_URL: process.env.SLICETEST_DATABASE_URL };
  try {
    delete process.env.CI;
    delete process.env.SLICETEST_DATABASE_URL;
    expect(resolveOptions(valid, "/").db.reuse).toBe(true);
    expect(resolveOptions({ ...valid, db: { url: "postgres://x/y" } }, "/").db.reuse).toBe(false);
    expect(resolveOptions({ ...valid, db: { reuse: false } }, "/").db.reuse).toBe(false);
    process.env.CI = "true";
    expect(resolveOptions(valid, "/").db.reuse).toBe(false);
    expect(resolveOptions({ ...valid, db: { reuse: true } }, "/").db.reuse).toBe(true);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("picks the engine from db.engine or the URL, and only uses SLICETEST_DATABASE_URL for the same engine", () => {
  const saved = process.env.SLICETEST_DATABASE_URL;
  try {
    delete process.env.SLICETEST_DATABASE_URL;
    expect(resolveOptions(valid, "/").db).toMatchObject({ engine: "postgres", image: "postgres:19-alpine" });
    expect(resolveOptions({ ...valid, db: { engine: "mysql" } }, "/").db).toMatchObject({ engine: "mysql", image: "mysql:9.7" });
    expect(resolveOptions({ ...valid, db: { url: "mysql://root:x@h/db" } }, "/").db.engine).toBe("mysql");

    process.env.SLICETEST_DATABASE_URL = "postgres://ci/postgres";
    expect(resolveOptions(valid, "/").db.url).toBe("postgres://ci/postgres");
    expect(resolveOptions({ ...valid, db: { engine: "mysql" } }, "/").db.url).toBeUndefined();

    process.env.SLICETEST_DATABASE_URL = "mysql://root:x@ci/mysql";
    expect(resolveOptions(valid, "/").db).toMatchObject({ engine: "mysql", url: "mysql://root:x@ci/mysql" });
    expect(resolveOptions({ ...valid, db: { engine: "postgres" } }, "/").db.url).toBeUndefined();

    process.env.SLICETEST_DATABASE_URL = "sqlserver://sa:x@ci:1433";
    expect(resolveOptions(valid, "/").db).toMatchObject({ engine: "mssql", url: "sqlserver://sa:x@ci:1433" });
    expect(resolveOptions({ ...valid, db: { engine: "mysql" } }, "/").db.url).toBeUndefined();
    delete process.env.SLICETEST_DATABASE_URL;
    expect(resolveOptions({ ...valid, db: { engine: "mssql" } }, "/").db).toMatchObject({ engine: "mssql", image: "mcr.microsoft.com/mssql/server:2025-latest", schemas: ["dbo"] });
    expect(resolveOptions({ ...valid, db: { url: "mssql://sa:x@h:1433" } }, "/").db.engine).toBe("mssql");
    expect(resolveOptions({ ...valid, db: { url: "sqlserver://sa:x@h:1433" } }, "/").db.engine).toBe("mssql");
  } finally {
    if (saved === undefined) delete process.env.SLICETEST_DATABASE_URL;
    else process.env.SLICETEST_DATABASE_URL = saved;
  }
});

test("db.server defaults to SLICETEST_DB_SERVER, then auto; the variable applies to postgres only", () => {
  const saved = process.env.SLICETEST_DB_SERVER;
  try {
    delete process.env.SLICETEST_DB_SERVER;
    expect(resolveOptions(valid, "/").db.server).toBe("auto");
    expect(resolveOptions({ ...valid, db: { server: "container" } }, "/").db.server).toBe("container");
    process.env.SLICETEST_DB_SERVER = "local";
    expect(resolveOptions(valid, "/").db.server).toBe("local");
    expect(resolveOptions({ ...valid, db: { server: "container" } }, "/").db.server).toBe("container");
    expect(resolveOptions({ ...valid, db: { engine: "mysql" } }, "/").db.server).toBe("auto");
    process.env.SLICETEST_DB_SERVER = "podman";
    expect(() => resolveOptions(valid, "/")).toThrow('SLICETEST_DB_SERVER must be "auto", "container" or "local", got "podman"');
  } finally {
    if (saved === undefined) delete process.env.SLICETEST_DB_SERVER;
    else process.env.SLICETEST_DB_SERVER = saved;
  }
});

test("gRPC: proto files as lists, the app waits for HTTP/2 on its own port, autoReply answers from the .proto", () => {
  const o = resolveOptions({ ...valid, grpc: { proto: "protos/orders.proto" }, stubs: [{ name: "billing", grpc: { proto: ["a.proto", "b.proto"], include: ["protos"] }, autoReply: true }, "mail"] }, "/");
  expect(o.grpc).toEqual({ stubs: { billing: { proto: ["a.proto", "b.proto"], include: ["protos"] } }, app: { proto: ["protos/orders.proto"], include: [], separatePort: false } });
  expect(o.app.ready).toEqual({ grpc: true });
  const apart = resolveOptions({ ...valid, grpc: { proto: "o.proto", separatePort: true, minCoverage: 50 } }, "/");
  expect(apart.app.ready).toEqual({ path: "/" });
  expect(apart.grpc.app).toEqual({ proto: ["o.proto"], include: [], separatePort: true, minCoverage: 50 });
  expect(resolveOptions(valid, "/").grpc).toEqual({ stubs: {} });
});

test("intercepted hosts are mapped to their stub, in lower case", () => {
  expect(resolveOptions({ ...valid, stubs: ["slack", { name: "github", hosts: ["api.github.com", "GitHub.com"] }] }, "/").intercept).toEqual({
    "api.github.com": "github",
    "github.com": "github",
  });
});

test("timeout is a positive whole number of milliseconds and reaches the resolved options", () => {
  expect(() => resolveOptions({ ...valid, timeout: 0 }, "/")).toThrow("timeout must be a positive whole number of milliseconds, got 0");
  expect(() => resolveOptions({ ...valid, timeout: "30s" as never }, "/")).toThrow('timeout must be a positive whole number of milliseconds, got "30s"');
  expect(resolveOptions({ ...valid, timeout: 20000 }, "/").timeout).toBe(20000);
  expect(resolveOptions(valid, "/").timeout).toBeUndefined();
});

test("app.scope and workers are validated", () => {
  expect(() => resolveOptions({ app: { command: "x", scope: "run" as never } }, "/")).toThrow('app.scope must be "file" or "worker", got "run"');
  expect(() => resolveOptions({ ...valid, workers: 0 }, "/")).toThrow("workers must be a positive whole number, got 0");
  expect(resolveOptions({ app: { command: "x", scope: "worker" }, workers: 2 }, "/")).toMatchObject({ app: { scope: "worker" }, workers: 2 });
});

test("db.factory.epoch is now, or a date", () => {
  expect(resolveOptions({ ...valid, db: { factory: { epoch: "now" } } }, "/").db.factory).toEqual({ epoch: "now" });
  expect(resolveOptions({ ...valid, db: { factory: { epoch: "2027-03-01" } } }, "/").db.factory).toEqual({ epoch: "2027-03-01" });
  expect(() => resolveOptions({ ...valid, db: { factory: { epoch: "tomorrow" } } }, "/")).toThrow('db.factory.epoch must be "now" or a date such as 2026-06-01 or 2026-06-01T09:00:00Z, got "tomorrow"');
  expect(() => resolveOptions({ ...valid, db: { factory: { epoch: 5 as never } } }, "/")).toThrow("db.factory.epoch must be");
  expect(() => resolveOptions({ ...valid, db: { factory: { start: "now" } as never } }, "/")).toThrow("unknown key db.factory.start");
  expect(() => resolveOptions({ ...valid, db: { factory: "now" as never } }, "/")).toThrow("db.factory must be { epoch }");
});

test("db.ignoreChanges is a list of columns or tables", () => {
  expect(resolveOptions({ ...valid, db: { ignoreChanges: ["updated_at", "sessions.*"] } }, "/").db.ignoreChanges).toEqual(["updated_at", "sessions.*"]);
  expect(() => resolveOptions({ ...valid, db: { ignoreChanges: "updated_at" as never } }, "/")).toThrow("db.ignoreChanges must be a list of columns or tables");
});

test("app.restart, app.reset and app.idle are validated, for the app and for services", () => {
  const ok = resolveOptions({ app: { command: "x", restart: "scenario", reset: { path: "/__test/reset" }, idle: { path: "/__test/idle", timeout: 2000 } }, services: { worker: { command: "y", restart: "scenario" } } }, "/");
  expect(ok.app).toMatchObject({ restart: "scenario", reset: { path: "/__test/reset" }, idle: { path: "/__test/idle", timeout: 2000 } });
  expect(ok.services.worker).toMatchObject({ restart: "scenario" });
  expect(() => resolveOptions({ app: { command: "x", restart: "always" as never } }, "/")).toThrow('app.restart must be "never" or "scenario", got "always"');
  expect(() => resolveOptions({ app: { command: "x", reset: "/reset" as never } }, "/")).toThrow("app.reset must be { path }");
  expect(() => resolveOptions({ app: { command: "x", idle: { path: "idle" } } }, "/")).toThrow('app.idle.path must be a path on the app starting with "/"');
  expect(() => resolveOptions({ app: { command: "x", idle: { path: "/idle", timeout: 0 } } }, "/")).toThrow("app.idle.timeout must be between 1 and 600000 milliseconds, got 0");
  expect(() => resolveOptions({ app: { command: "x", reset: { path: "/r", verb: "POST" } as never } }, "/")).toThrow('unknown key app.reset.verb');
  expect(() => resolveOptions({ app: { command: "x" }, services: { w: { command: "y", idle: { path: "x" } } } }, "/")).toThrow('services.w.idle.path must be a path on the app starting with "/"');
  // These resolve to another host with new URL(path, base).
  for (const path of ["//evil.example/x", "/\\evil.example", "/ /evil", "/\t/evil.example"]) {
    expect(() => resolveOptions({ app: { command: "x", reset: { path } } }, "/"), path).toThrow("must be a path on the app");
  }
  expect(() => resolveOptions({ app: { command: "x", idle: { path: "/idle", timeout: 1e12 } } }, "/")).toThrow("between 1 and 600000");
  expect(() => resolveOptions({ app: { command: "x", reset: { path: "/r", method: "TRACE" } } }, "/")).toThrow("method must be GET, POST, PUT, PATCH, DELETE or HEAD");
  expect(resolveOptions({ app: { command: "x", reset: { path: "/r/a?b=c", method: "put" } } }, "/").app.reset).toEqual({ path: "/r/a?b=c", method: "put" });
});

test("env values written as YAML numbers or booleans become the strings a process sees", () => {
  const out = resolveOptions(
    {
      app: { command: "x", env: { PORT: "{{app.port}}", DEBUG: true, WORKERS: 2 as never } as never },
      services: { worker: { command: "y", env: { CONCURRENCY: 4 } as never } },
      containers: { cache: { image: "redis", port: 6379, env: { MAXMEMORY: 0 } as never } },
      db: { migrate: { command: "make migrate", env: { VERBOSE: false } as never } },
    },
    "/",
  );
  expect(out.app.env).toEqual({ PORT: "{{app.port}}", DEBUG: "true", WORKERS: "2" });
  expect(out.services.worker!.env).toEqual({ CONCURRENCY: "4" });
  expect(out.containers.cache!.env).toEqual({ MAXMEMORY: "0" });
  expect((out.db.migrate as { env?: unknown }).env).toEqual({ VERBOSE: "false" });
  expect(() => resolveOptions({ app: { command: "x", env: { DEBUG: null } as never } }, "/")).toThrow("app.env.DEBUG must be a string, a number or true/false, got null");
  expect(() => resolveOptions({ app: { command: "x", env: { A: { b: 1 } } as never } }, "/")).toThrow('app.env.A must be a string, a number or true/false, got {"b":1}');
  expect(() => resolveOptions({ app: { command: "x", env: ["PORT=1"] as never } }, "/")).toThrow("app.env maps variable names to values");
  expect(() => resolveOptions({ ...valid, containers: { cache: { image: "redis", port: 6379, env: { A: [] } as never } } }, "/")).toThrow("containers.cache.env.A must be");
});

test("network is passed on as written, and defaults to nothing (the environment decides)", () => {
  expect(resolveOptions(valid, "/").network).toEqual({});
  const network = { proxy: "http://jane:pw@proxy.corp:8080", noProxy: [".corp.example", "10.0.0.0/8"], ca: ["certs/corp.pem"] };
  expect(resolveOptions({ ...valid, network }, "/").network).toEqual(network);
  expect(resolveOptions({ ...valid, network: { proxy: false } }, "/").network).toEqual({ proxy: false });
});

test("browser: the page opens the app by default, screenshots go under the root, SLICETEST_HEADED shows the window", () => {
  const before = process.env.SLICETEST_HEADED;
  try {
    delete process.env.SLICETEST_HEADED;
    expect(resolveOptions(valid, "/root").browser).toEqual({ url: "{{app.url}}", name: "chromium", headless: true, screenshots: path.resolve("/root", "node_modules/.cache/slicetest/screenshots") });
    expect(resolveOptions({ ...valid, browser: { url: "{{service.web}}", name: "firefox", screenshots: "out/shots" } }, "/root").browser).toMatchObject({ url: "{{service.web}}", name: "firefox", screenshots: path.resolve("/root", "out/shots") });
    expect(resolveOptions({ ...valid, browser: { screenshots: false } }, "/root").browser.screenshots).toBe(false);
    process.env.SLICETEST_HEADED = "1";
    expect(resolveOptions({ ...valid, browser: { headless: true } }, "/root").browser.headless).toBe(false);
  } finally {
    if (before === undefined) delete process.env.SLICETEST_HEADED;
    else process.env.SLICETEST_HEADED = before;
  }
});

test("a top-level key put inside a section is named as top-level", () => {
  expect(() => resolveOptions({ app: { command: "x" }, network: { offline: true } as never }, "/p")).toThrow('unknown key network.offline; "offline" is a top-level key');
});
