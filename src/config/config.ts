import path from "node:path";
import type { AuthOptions } from "../stubs/auth.js";
import type { RequestOptions } from "../protocols/http.js";
import type { NetworkOptions } from "../network/network.js";
import { REDACT_KEYS, type RedactOptions } from "../reporting/redact.js";
import { editDistance } from "../util/edit-distance.js";
import { epochOf } from "../database/factory.js";
import { RENAMED_KEYS, withCurrentKeys, type RenamedKey } from "./renamed-keys.js";

export interface SlicetestOptions {
  app: AppOptions;
  /** The database, or `false` for an app without one: no container, no resets, no `{{db.*}}`. */
  db?: DbOptions | false;
  /**
   * Outbound HTTP services to stub. Each gets its own server, referenced as `{{stub.<name>}}` in `app.env`.
   * With `{ name, openapi }`, the app's calls to it and the stub's replies are checked against that service's spec.
   * With `autoReply: true` as well, calls no route matches are answered from the spec (its examples, or values
   * built from its schemas) instead of failing, so you only register the routes a scenario cares about.
   */
  stubs?: (string | StubOptions)[];
  /**
   * The app's own OpenAPI 3 spec (YAML or JSON, relative to the root). Every
   * response the app gives during a scenario must be documented and match its
   * schema, or the scenario fails. At the end of the run, slicetest prints which
   * documented responses the scenarios produced; with `minCoverage` (percent),
   * a lower coverage fails the run. `report: "full"` prints a line per operation
   * (the default is a summary; the HTML report and the CI job summary list them all).
   */
  openapi?: string | { spec?: string; fromApp?: string; minCoverage?: number; report?: "summary" | "full" };
  /** Defaults for every request made with `http`, e.g. `{ headers: { accept: "application/json" } }`. */
  http?: RequestOptions;
  /**
   * The app's own gRPC API: its `.proto` files. Scenarios call it with `grpc.call()` (YAML: `grpc:` steps);
   * requests are checked against the files before they are sent, replies when they arrive, and at the end of
   * the run slicetest prints which methods the scenarios called (`minCoverage`, percent, fails a lower run).
   */
  grpc?: GrpcAppOptions;
  /**
   * Other processes the app needs: a queue worker, another microservice, a
   * mock written in another language. They start before the app, in order, and
   * are watched like the app: a crash fails the scenario and they're restarted.
   * Their URL is `{{service.<name>}}` and their port `{{service.<name>.port}}`,
   * usable in `app.env` and in the env of services declared after them. A service that
   * names `{{app.url}}` or `{{app.port}}` (a frontend in front of the API) starts after the app.
   */
  services?: Record<string, ServiceOptions>;
  /**
   * Containers the app depends on besides the database: Redis, Elasticsearch,
   * MinIO, LocalStack. Each test file gets its own, reachable at
   * `{{container.<name>}}` (`host:port`), `{{container.<name>.host}}` and
   * `{{container.<name>.port}}`. `reset` runs inside it before every scenario.
   */
  containers?: Record<string, ContainerOptions>;
  /**
   * Catch the mail the app sends. An SMTP server (no TLS, any credentials)
   * listens at `{{mail.host}}` / `{{mail.port}}` (`{{mail.url}}` is `smtp://host:port`);
   * scenarios read what arrived with `mail.messages()` / `mail.waitFor()`.
   */
  mail?: boolean;
  /**
   * Keep the app off the network: its HTTP(S) calls may only reach localhost and the
   * hosts of stubs with `hosts`. A call anywhere else is refused and fails the
   * scenario, naming the host, so a forgotten stub can't reach a real service.
   */
  offline?: boolean;
  /**
   * Values to hide in everything slicetest writes: failure output, CI annotations, session and MCP
   * reports, traces, recordings and saved scenarios. Credential headers and names (`password`, `token`, …)
   * are hidden by default; `false` hides nothing. Scenarios still compare the real values.
   */
  redact?: false | RedactOptions;
  /**
   * How slicetest reaches hosts no stub answers (passing the app's calls on, recording stubs)
   * on a network with a mandatory proxy or a TLS-inspecting one. Without it, slicetest uses
   * HTTPS_PROXY / HTTP_PROXY / NO_PROXY and the CAs found on the machine (NODE_EXTRA_CA_CERTS,
   * SSL_CERT_FILE, the OS store, the JVM's trust store).
   */
  network?: NetworkOptions;
  /**
   * Fail a scenario that registered a stub route the app never called: the test may not be
   * exercising what it set up. Routes marked `.optional()` (YAML `optional: true`) are exempt.
   */
  strictStubs?: boolean;
  /**
   * Most Vitest workers to run test files in (Vitest's `maxWorkers`). Each worker has
   * its own app and database; with `app.scope: "worker"`, fewer workers means fewer app
   * starts, which is what makes a slow-starting app fast to test.
   */
  workers?: number;
  /**
   * How long a scenario may run, in ms, unless it sets its own `timeout` (Vitest's `testTimeout`, 5000 ms by default).
   * `npx slicetest --timeout <ms>` overrides it for one run.
   */
  timeout?: number;
  /**
   * An OpenID Connect issuer for apps that verify JWTs. The app gets
   * `{{auth.issuer}}`, `{{auth.jwks}}` and `{{auth.audience}}`; scenarios mint
   * tokens with `auth.token({ sub, roles })`. `true`, or `{ audience, claims }`.
   */
  auth?: boolean | AuthOptions;
  /**
   * The browser behind `page` in scenarios from `slicetest/browser` (Playwright, an optional peer dependency).
   * `url` is where `page.goto("/")` goes: the app by default, or a frontend among `services` (`"{{service.web}}"`).
   */
  browser?: BrowserOptions;
}

export interface BrowserOptions {
  /** Base URL for `page.goto()`. Default `"{{app.url}}"`; takes the same placeholders as `app.env`. */
  url?: string;
  /** Playwright's browser: `"chromium"` (default), `"firefox"` or `"webkit"`. */
  name?: "chromium" | "firefox" | "webkit";
  /** `false` shows the window. Default `true`; `SLICETEST_HEADED=1` overrides it for one run. */
  headless?: boolean;
  /**
   * Where a failed scenario's screenshot is written, relative to the root, or `false` for none.
   * Default `node_modules/.cache/slicetest/screenshots`. Screenshots aren't redacted.
   */
  screenshots?: string | false;
}

export interface CliConfig extends SlicetestOptions {
  include?: string[];
}

export interface ContainerOptions {
  image: string;
  /** The port the service listens on inside the container. */
  port: number;
  env?: Record<string, string>;
  command?: string[];
  /** Wait for this log line instead of the port accepting connections. */
  ready?: { log: string };
  /** Command run inside the container before each scenario, e.g. `["redis-cli", "FLUSHALL"]`. */
  reset?: string[];
}

/** `.proto` files of a gRPC service. */
export interface ProtoOptions {
  /** A `.proto` file, or several, relative to the root. */
  proto: string | string[];
  /** Directories imports are looked up in (like `protoc -I`), relative to the root. The root itself is always searched. */
  include?: string[];
}

export interface GrpcAppOptions extends ProtoOptions {
  /**
   * `false` (default): the app serves gRPC on `{{app.port}}`. `true`: on a port of its own, `{{app.grpcPort}}`
   * (handed to the app as `GRPC_PORT` when `app.env` isn't given), for apps that serve HTTP and gRPC apart.
   */
  separatePort?: boolean;
  /** Fail the run when the scenarios called fewer than this percentage of the methods. */
  minCoverage?: number;
}

export interface StubOptions {
  name: string;
  /**
   * A gRPC service instead of an HTTP one: its `.proto` files. `{{stub.<name>}}` is then `127.0.0.1:<port>`,
   * routes are `stub(name).grpc("package.Service/Method")`, and calls and replies are checked against the files.
   */
  grpc?: ProtoOptions;
  /** The provider's OpenAPI spec: the app's calls and the stub's replies are checked against it. */
  openapi?: string;
  /** Answer calls no route matches from the spec's examples or schemas. Needs `openapi`. */
  autoReply?: boolean;
  /**
   * The real service's base URL, e.g. `https://api.github.com`. Calls no route
   * matches are answered from `recordings`; run with `SLICETEST_RECORD=<name>`
   * (or `=1` for every stub) to forward the ones without a recording to this
   * URL and record the answers.
   */
  upstream?: string;
  /** Recordings file, relative to the root. Default `recordings/<name>.yaml`. */
  recordings?: string;
  /**
   * Hosts the app calls directly, e.g. `["api.github.com"]`: their HTTP and HTTPS
   * traffic is answered by this stub, for apps whose URLs can't be set from the
   * environment. The app is started with proxy variables and a test CA it trusts.
   */
  hosts?: string[];
}

export interface ServiceOptions extends Omit<AppOptions, "ready"> {
  /** Default: no wait (for workers that don't listen). `{ path }` polls the service's own port. */
  ready?: AppOptions["ready"];
}

type ResolvedReady = { path: string } | { log: string; flags: string } | { grpc: true };

/** A process to start, with `ready` made JSON-serializable. The app always has `ready`; services may not. */
export type ResolvedProcess = Omit<AppOptions, "ready" | "scope"> & {
  ready?: ResolvedReady;
  /** Set by slicetest (proxy variables for intercepted hosts); `env` overrides it. */
  baseEnv?: Record<string, string>;
};

export interface AppOptions {
  /** Command that starts the app, run through the shell. */
  command: string;
  /**
   * Command run once per run, before any worker starts the process, e.g.
   * `npm run build` for an app started with `next start`. Runs in `cwd` while
   * the database starts. Not repeated on re-runs in watch mode.
   */
  build?: string;
  cwd?: string;
  /**
   * Environment passed to the app. Values may reference
   * `{{app.port}}`, `{{db.url}}` and `{{stub.<name>}}`.
   * Defaults to `{ PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}" }`.
   */
  env?: Record<string, string>;
  /**
   * How to tell the app is up. Defaults to polling `GET /` until it answers (with a top-level `grpc` on the app's
   * own port: `{ grpc: true }`). `{ grpc: true }` waits until the port accepts an HTTP/2 connection.
   */
  ready?: { path: string } | { log: string | RegExp } | { grpc: true };
  /** Milliseconds to wait for readiness. Default 30000. */
  readyTimeout?: number;
  /**
   * `"file"` (default) starts the app, stubs and services for each test file.
   * `"worker"` starts them once per Vitest worker and keeps them for every file that
   * worker runs, for apps that take seconds to start (a JVM, a large framework). It
   * turns off Vitest's per-file module isolation (`isolate: false`).
   */
  scope?: "file" | "worker";
  /**
   * `"scenario"`: stop before the reset, start after. Not a cure for other processes, containers without `reset`
   * or files. Default `"never"`: the process, and its caches and timers, outlive the scenario. Also on `services`.
   */
  restart?: "never" | "scenario";
  /**
   * Endpoint that drops in-process state, called after the reset. Not for work already in flight: it can still
   * write before the call, so use `idle` or `restart`. A status of 400+ fails the scenario.
   */
  reset?: HookOptions;
  /**
   * 2xx once no background work is left. Not a fixed sleep: slicetest can't know when a job is done.
   * Still busy after `timeout`: the scenario fails and the process is restarted.
   */
  idle?: HookOptions;
}

/** Sent by slicetest itself; not the scenario's `http` client. */
export interface HookOptions {
  path: string;
  /** Default `POST` for `reset`, `GET` for `idle`. */
  method?: string;
  /** Milliseconds: how long `idle` is polled, or a `reset` request may take. Default 5000. */
  timeout?: number;
}

export interface DbOptions {
  /**
   * `postgres` (default), `mysql`, `mssql` (SQL Server) or `sqlite`. Inferred from `url` when it starts with
   * `mysql://`, or `sqlserver://` / `mssql://`.
   * MySQL needs the `mysql2` package, and `@testcontainers/mysql` unless `url` is given; SQL Server needs `mssql`,
   * and `@testcontainers/mssqlserver` and `acceptEula` unless `url` is given.
   * SQLite needs Node.js 22.5+ and nothing else: no server, no container. The app gets
   * `{{db.url}}` as `sqlite:////absolute/path/to/file.db` and `{{db.path}}` as the file path.
   */
  engine?: "postgres" | "mysql" | "mssql" | "sqlite";
  /**
   * Image used when no `url` is given. Default `postgres:19-alpine`, `mysql:9.7` for MySQL, or
   * `mcr.microsoft.com/mssql/server:2025-latest` for SQL Server.
   */
  image?: string;
  /**
   * SQL Server's container image starts only once its license is accepted. `true` accepts the Microsoft
   * SQL Server EULA (https://go.microsoft.com/fwlink/?linkid=857698) for the container slicetest starts;
   * not needed with `url`.
   */
  acceptEula?: boolean;
  /**
   * How to start the server when no `url` is given: `auto` (default) uses a container, or PostgreSQL installed
   * on the machine when there is no container runtime; `container` and `local` use only that. Defaults to the
   * `SLICETEST_DB_SERVER` environment variable. `local` is for Postgres only.
   */
  server?: "auto" | "container" | "local";
  /**
   * Use an existing server instead of starting a container. Must point at a superuser (root) connection.
   * Defaults to the `SLICETEST_DATABASE_URL` environment variable, which is handy in CI.
   */
  url?: string;
  migrate?: MigrateOptions;
  /** Files (relative to the vitest root) applied after every reset: SQL, or YAML / JSON rows per table (`plans: [{ id: 1 }]`). */
  seed?: string | string[];
  /** Schemas whose tables are reset between scenarios. Default `["public"]`, or `["dbo"]` for SQL Server. */
  schemas?: string[];
  /** Extra tables kept across resets, in addition to known migration bookkeeping tables. On Postgres, also sequences not to set back. */
  keep?: string[];
  /**
   * Columns and tables `db.changes()`, YAML `changes` steps, `trace()` and the failure output leave out:
   * `updated_at` (that column in every table), `orders.synced_at`, `sessions.*` (a whole table).
   * For values the app sets on every write, so they don't fail a `toEqual` or a snapshot.
   */
  ignoreChanges?: string[];
  /**
   * Where `db.make` starts counting the dates it fills in (a required `timestamp` or `date` column without a default).
   * `epoch`: "2026-01-01" (the default), `now`, or a date such as "2026-06-01T09:00:00Z". With `now`, a made `updated_at`
   * follows a `created_at` the database filled with `DEFAULT now()`, but the values differ from run to run.
   */
  factory?: { epoch?: string };
  /**
   * Keep the Postgres container running between runs and cache the migrated
   * template by the contents of the migrations, so a run with unchanged
   * migrations skips both container start-up and migrating.
   * Default: on, except when `CI` is set or `url` is given.
   */
  reuse?: boolean;
  /**
   * Record the SQL the app runs: `{{db.url}}` points the app at a proxy that
   * reads the wire protocol (Postgres and MySQL), so `db.queries()` lists every
   * statement, whatever the app's language or driver. Off by default.
   */
  queries?: boolean;
  /**
   * For apps on Neon's serverless driver over HTTP (`neon()` from @neondatabase/serverless,
   * drizzle-orm/neon-http): `{{db.url}}` becomes a Neon-style connection string, and
   * slicetest answers the driver's HTTP queries from the test database. Postgres only.
   */
  neon?: boolean;
}

export type MigrateOptions =
  | { atlas: { dir: string } }
  | { sql: string }
  | {
      command: string;
      /**
       * Files or directories the command reads (e.g. `["prisma/migrations"]`).
       * With `reuse`, the migrated template is cached until one of them changes;
       * without `inputs`, the command runs on every run.
       */
      inputs?: string[];
      /**
       * Extra environment for the command, for tools that don't read `DATABASE_URL`
       * (Laravel's `DB_HOST`, EF Core's connection string): `{ DB_HOST: "{{db.host}}" }`.
       * The command itself may use the same `{{db.*}}` placeholders.
       */
      env?: Record<string, string>;
    };

/** Normalized shape passed from the plugin to globalSetup and workers. Must stay JSON-serializable. */
export interface ResolvedOptions {
  root: string;
  app: ResolvedProcess & { ready: ResolvedReady; scope?: "file" | "worker" };
  services: Record<string, ResolvedProcess>;
  containers: Record<string, ContainerOptions>;
  mail: boolean;
  offline: boolean;
  redact: false | RedactOptions;
  network: NetworkOptions;
  strictStubs: boolean;
  workers?: number;
  timeout?: number;
  auth: AuthOptions | false;
  db: Required<Pick<DbOptions, "engine" | "image" | "server" | "schemas" | "keep" | "reuse">> & Omit<DbOptions, "engine" | "image" | "server" | "schemas" | "keep" | "reuse"> & {
    /** `db: false`: the app has no database. */
    none?: boolean;
  };
  stubs: string[];
  /** Spec files, resolved against the root: the app's, and per stub name. */
  /** `fromApp`: a path the running app serves its own spec at (springdoc, FastAPI, NestJS). */
  openapi: { app?: string; fromApp?: string; minCoverage?: number; report: "summary" | "full"; stubs: Record<string, string>; autoReply: string[] };
  /** Stubs backed by recordings of a real service; `record` when SLICETEST_RECORD selects them. */
  recordings: Record<string, { file: string; upstream: string; record: boolean }>;
  /** Intercepted host (lower case) → the stub that answers it. */
  intercept: Record<string, string>;
  http?: RequestOptions;
  /** `.proto` files of gRPC stubs, by stub name, and of the app's own gRPC API. */
  grpc: { stubs: Record<string, { proto: string[]; include: string[] }>; app?: { proto: string[]; include: string[]; separatePort: boolean; minCoverage?: number } };
  browser: Required<Pick<BrowserOptions, "url" | "name" | "headless" | "screenshots">>;
}

/** The config files `npx slicetest` (and `slicetest()` without options) look for, in order. */
export const CONFIG_NAMES = ["slicetest.config.yaml", "slicetest.config.yml", "slicetest.config.json"];

/** `source` names where options given in code came from, for the deprecation warnings; a file's were renamed when it was read. */
export function resolveOptions(opts: SlicetestOptions, root: string, source = "slicetest() options", renames: readonly RenamedKey[] = RENAMED_KEYS): ResolvedOptions {
  opts = withCurrentKeys(opts, source, renames);
  validate(opts);
  opts = withStringEnv(opts);
  return {
    root,
    app: { ...opts.app, ready: resolveReady(opts.app.ready ?? (opts.grpc && !opts.grpc.separatePort ? { grpc: true } : { path: "/" })) },
    services: Object.fromEntries(
      Object.entries(opts.services ?? {}).map(([name, s]) => [name, { ...s, ready: s.ready && resolveReady(s.ready) }]),
    ),
    containers: opts.containers ?? {},
    mail: opts.mail ?? false,
    offline: opts.offline ?? false,
    redact: opts.redact ?? {},
    network: opts.network ?? {},
    strictStubs: opts.strictStubs ?? false,
    workers: opts.workers,
    timeout: opts.timeout,
    auth: opts.auth === true ? {} : (opts.auth ?? false),
    db: opts.db === false ? { ...resolveDb({}), none: true } : resolveDb(opts.db ?? {}),
    stubs: (opts.stubs ?? []).map(stubName),
    openapi: {
      app: typeof opts.openapi === "object" ? opts.openapi.spec : opts.openapi,
      fromApp: typeof opts.openapi === "object" ? opts.openapi.fromApp : undefined,
      minCoverage: typeof opts.openapi === "object" ? opts.openapi.minCoverage : undefined,
      report: (typeof opts.openapi === "object" && opts.openapi.report) || "summary",
      stubs: Object.fromEntries((opts.stubs ?? []).flatMap((s) => (typeof s === "object" && s.openapi ? [[s.name, s.openapi]] : []))),
      autoReply: (opts.stubs ?? []).flatMap((s) => (typeof s === "object" && s.autoReply ? [s.name] : [])),
    },
    recordings: resolveRecordings(opts.stubs ?? []),
    intercept: Object.fromEntries((opts.stubs ?? []).flatMap((s) => (typeof s === "object" ? (s.hosts ?? []).map((h) => [h.toLowerCase(), s.name]) : []))),
    http: opts.http,
    grpc: {
      stubs: Object.fromEntries((opts.stubs ?? []).flatMap((s) => (typeof s === "object" && s.grpc ? [[s.name, protoFiles(s.grpc)]] : []))),
      ...(opts.grpc ? { app: { ...protoFiles(opts.grpc), separatePort: opts.grpc.separatePort ?? false, ...(opts.grpc.minCoverage !== undefined ? { minCoverage: opts.grpc.minCoverage } : {}) } } : {}),
    },
    browser: {
      url: opts.browser?.url ?? "{{app.url}}",
      name: opts.browser?.name ?? "chromium",
      headless: process.env.SLICETEST_HEADED === "1" ? false : (opts.browser?.headless ?? true),
      screenshots: opts.browser?.screenshots === false ? false : path.resolve(root, opts.browser?.screenshots ?? "node_modules/.cache/slicetest/screenshots"),
    },
  };
}

function protoFiles(p: ProtoOptions) {
  return { proto: Array.isArray(p.proto) ? p.proto : [p.proto], include: p.include ?? [] };
}

/** YAML reads `DEBUG: true` and `WORKERS: 2` as a boolean and a number; a process only takes strings. */
function withStringEnv(opts: SlicetestOptions): SlicetestOptions {
  const str = <T extends { env?: Record<string, string> }>(p: T): T => (p.env ? { ...p, env: Object.fromEntries(Object.entries(p.env).map(([k, v]) => [k, String(v)])) } : p);
  const db = opts.db && opts.db.migrate && "command" in opts.db.migrate ? { ...opts.db, migrate: str(opts.db.migrate) } : opts.db;
  return {
    ...opts,
    app: str(opts.app),
    ...(opts.services ? { services: Object.fromEntries(Object.entries(opts.services).map(([n, s]) => [n, str(s)])) } : {}),
    ...(opts.containers ? { containers: Object.fromEntries(Object.entries(opts.containers).map(([n, c]) => [n, str(c)])) } : {}),
    ...(db !== undefined ? { db } : {}),
  };
}

function resolveRecordings(stubs: (string | StubOptions)[]): ResolvedOptions["recordings"] {
  const withUpstream = stubs.filter((s): s is StubOptions & { upstream: string } => typeof s === "object" && !!s.upstream);
  const env = (process.env.SLICETEST_RECORD ?? "").trim();
  const all = ["1", "true", "all", "*"].includes(env.toLowerCase());
  const names = all || !env ? [] : env.split(",").map((n) => n.trim()).filter(Boolean);
  for (const n of names) {
    if (!withUpstream.some((s) => s.name === n)) {
      throw new Error(`slicetest: SLICETEST_RECORD names "${n}", but no stub of that name has an upstream. Stubs with one: ${withUpstream.map((s) => s.name).join(", ") || "(none)"}`);
    }
  }
  return Object.fromEntries(
    withUpstream.map((s) => [s.name, { file: s.recordings ?? `recordings/${s.name}.yaml`, upstream: s.upstream, record: all || names.includes(s.name) }]),
  );
}

function resolveReady(ready: NonNullable<AppOptions["ready"]>): ResolvedReady {
  if ("grpc" in ready) return { grpc: true };
  if (!("log" in ready)) return ready;
  return typeof ready.log === "string" ? { log: escapeRegExp(ready.log), flags: "" } : { log: ready.log.source, flags: ready.log.flags };
}

/** The engine a database URL is for, by its scheme. */
function engineOfUrl(u: string): "postgres" | "mysql" | "mssql" {
  return /^mysql:/i.test(u) ? "mysql" : /^(sqlserver|mssql):/i.test(u) ? "mssql" : "postgres";
}

function resolveDb(db: DbOptions): ResolvedOptions["db"] {
  const env = process.env.SLICETEST_DATABASE_URL || undefined;
  const engine = db.engine ?? engineOfUrl(db.url ?? env ?? "");
  // The environment variable names one server for the whole CI job; a project on another engine starts its own.
  const url = engine === "sqlite" ? undefined : (db.url ?? (env && engineOfUrl(env) === engine ? env : undefined));
  // Like SLICETEST_DATABASE_URL, the variable is for a whole CI job: projects it doesn't apply to ignore it.
  const envServer = process.env.SLICETEST_DB_SERVER || undefined;
  if (envServer !== undefined && !SERVERS.includes(envServer as never)) throw new Error(`slicetest: SLICETEST_DB_SERVER must be ${SERVERS.map((v) => `"${v}"`).join(", ").replace(/, ([^,]*)$/, " or $1")}, got ${JSON.stringify(envServer)}`);
  const server = db.server ?? (engine === "postgres" ? (envServer as DbOptions["server"]) : undefined) ?? "auto";
  return {
    image: engine === "mysql" ? "mysql:9.7" : engine === "mssql" ? "mcr.microsoft.com/mssql/server:2025-latest" : engine === "sqlite" ? "" : "postgres:19-alpine",
    schemas: [engine === "mssql" ? "dbo" : "public"],
    keep: [],
    ...db,
    engine,
    url,
    server,
    reuse: db.reuse ?? (!url && !process.env.CI),
  };
}

const SERVERS = ["auto", "container", "local"] as const;

export const TOP_LEVEL_KEYS = ["app", "db", "stubs", "openapi", "http", "grpc", "services", "containers", "mail", "offline", "redact", "network", "strictStubs", "workers", "timeout", "auth", "browser", "include"] as const satisfies readonly (keyof SlicetestOptions | "include")[];
export const NETWORK_KEYS = ["proxy", "noProxy", "ca"] as const satisfies readonly (keyof NetworkOptions)[];
export const APP_KEYS = ["command", "build", "cwd", "env", "ready", "readyTimeout", "scope", "restart", "reset", "idle", "baseEnv"] as const;
export const STUB_KEYS = ["name", "openapi", "grpc", "autoReply", "upstream", "recordings", "hosts"] as const satisfies readonly (keyof StubOptions)[];
export const CONTAINER_KEYS = ["image", "port", "env", "command", "ready", "reset"] as const satisfies readonly (keyof ContainerOptions)[];
export const PROTO_KEYS = ["proto", "include"] as const satisfies readonly (keyof ProtoOptions)[];
export const GRPC_KEYS = ["proto", "include", "separatePort", "minCoverage"] as const satisfies readonly (keyof GrpcAppOptions)[];
export const FACTORY_KEYS = ["epoch"] as const;
export const DB_KEYS = ["engine", "image", "acceptEula", "server", "url", "migrate", "seed", "schemas", "keep", "ignoreChanges", "factory", "reuse", "queries", "neon"] as const satisfies readonly (keyof DbOptions)[];
/** One of these per `ready`, on the app and on services. */
export const READY_KEYS = ["path", "log", "grpc"] as const;
export const HOOK_KEYS = ["path", "method", "timeout"] as const satisfies readonly (keyof HookOptions)[];
export const HTTP_KEYS = ["headers", "query", "follow", "timeout"] as const satisfies readonly (keyof RequestOptions)[];
export const OPENAPI_KEYS = ["spec", "fromApp", "minCoverage", "report"] as const;
export const AUTH_KEYS = ["audience", "claims"] as const satisfies readonly (keyof AuthOptions)[];
/** The keys each kind of `db.migrate` takes, the kind's own key first. */
export const MIGRATE_KEYS = { atlas: ["atlas"], sql: ["sql"], command: ["command", "inputs", "env"] } as const;
export const ATLAS_KEYS = ["dir"] as const;
export const CONTAINER_READY_KEYS = ["log"] as const;
export const BROWSER_KEYS = ["url", "name", "headless", "screenshots"] as const satisfies readonly (keyof BrowserOptions)[];
const BROWSER_NAMES = ["chromium", "firefox", "webkit"] as const;

function validate(opts: SlicetestOptions) {
  const fail = (msg: string) => {
    throw new Error(`slicetest: invalid config: ${msg}`);
  };
  // A misspelt key (`stub:`, `strictstubs:`) would otherwise be ignored without a word; YAML configs have no type checker.
  // `parent` is the object this one sits in: `ready: { timeout }` is read as `readyTimeout` of that parent.
  const checkKeys = (value: unknown, allowed: readonly string[], where: string, parent?: { key: string; allowed: readonly string[]; where: string }) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const key of Object.keys(value)) {
      if (allowed.includes(key) || key === "$schema") continue;
      const joined = parent && key && parent.key + key.charAt(0).toUpperCase() + key.slice(1);
      if (parent && joined && parent.allowed.includes(joined)) fail(`unknown key ${where}${key}; did you mean "${parent.where}${joined}"?`);
      // Close in spelling, or sharing the first four letters (`servers` / `services`, `migrations` / `migrate`).
      const near = allowed
        .map((k) => ({ k, d: editDistance(k.toLowerCase(), key.toLowerCase()) }))
        .filter(({ k, d }) => d <= Math.max(2, Math.floor(key.length / 3)) || (key.length >= 4 && k.toLowerCase().startsWith(key.slice(0, 4).toLowerCase())))
        .sort((a, b) => a.d - b.d)[0];
      const top = where && (TOP_LEVEL_KEYS as readonly string[]).includes(key) ? `; "${key}" is a top-level key` : undefined;
      const hint = near ? `; did you mean "${near.k}"?` : (top ?? ` (expected ${allowed.join(", ")})`);
      fail(`unknown key ${where}${key}${hint}`);
    }
  };
  checkKeys(opts, TOP_LEVEL_KEYS, "");
  const isMapping = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  if (opts?.stubs !== undefined && !Array.isArray(opts.stubs)) fail(`stubs must be a list of stub names or { name, openapi, grpc, … }, got ${JSON.stringify(opts.stubs)}`);
  if (opts?.services !== undefined && !isMapping(opts.services)) fail(`services maps names to processes, e.g. { worker: { command: "node worker.js" } }, got ${JSON.stringify(opts.services)}`);
  if (opts?.containers !== undefined && !isMapping(opts.containers)) fail(`containers maps names to images, e.g. { cache: { image: "redis:8-alpine", port: 6379 } }, got ${JSON.stringify(opts.containers)}`);
  checkKeys(opts?.app, APP_KEYS, "app.");
  if (opts?.db) checkKeys(opts.db, DB_KEYS, "db.");
  for (const stub of opts?.stubs ?? []) if (typeof stub === "object" && stub) checkKeys(stub, STUB_KEYS, `stubs.${stub.name ?? "?"}.`);
  for (const stub of opts?.stubs ?? []) if (typeof stub === "object" && stub?.grpc) checkKeys(stub.grpc, PROTO_KEYS, `stubs.${stub.name ?? "?"}.grpc.`);
  checkKeys(opts?.grpc, GRPC_KEYS, "grpc.");
  const redact = opts?.redact as unknown;
  if (redact !== undefined && redact !== false) {
    if (!redact || typeof redact !== "object" || Array.isArray(redact)) fail(`redact must be false or { ${REDACT_KEYS.join(", ")} }, got ${JSON.stringify(redact)}`);
    checkKeys(redact, REDACT_KEYS, "redact.");
    const r = redact as Record<string, unknown>;
    for (const key of ["keys", "headers", "columns", "patterns"]) {
      if (r[key] !== undefined && !(Array.isArray(r[key]) && (r[key] as unknown[]).every((v) => typeof v === "string" && v))) fail(`redact.${key} must be a list of strings, got ${JSON.stringify(r[key])}`);
    }
    for (const column of (r.columns ?? []) as string[]) {
      if (!/^[^.].*\.[^.]+$/.test(column)) fail(`redact.columns takes table.column (users.email, or *.ssn for every table), got ${JSON.stringify(column)}`);
    }
    ((r.patterns ?? []) as string[]).forEach((p, i) => {
      try {
        new RegExp(p);
      } catch (e) {
        fail(`redact.patterns[${i}] isn't a regular expression: ${(e as Error).message}`);
      }
    });
    if (r.defaults !== undefined && typeof r.defaults !== "boolean") fail(`redact.defaults must be true or false, got ${JSON.stringify(r.defaults)}`);
  }
  for (const [name, service] of Object.entries(opts?.services ?? {})) checkKeys(service, APP_KEYS, `services.${name}.`);
  for (const [name, container] of Object.entries(opts?.containers ?? {})) checkKeys(container, CONTAINER_KEYS, `containers.${name}.`);
  if (!opts?.app || typeof opts.app.command !== "string" || !opts.app.command.trim()) {
    fail("app.command is required, e.g. { app: { command: \"node server.js\" } }");
  }
  const checkReady = (ready: AppOptions["ready"], where: string) => {
    if (ready === undefined) return;
    const kinds = ready && typeof ready === "object" && !Array.isArray(ready) ? READY_KEYS.filter((k) => k in ready) : [];
    const parent = { key: "ready", allowed: APP_KEYS, where: `${where}.` };
    if (ready && typeof ready === "object" && kinds.length === 0) checkKeys(ready, READY_KEYS, `${where}.ready.`, parent);
    if (kinds.length === 0) fail(`${where}.ready must be { path }, { log } or { grpc: true }`);
    if (kinds.length > 1) fail(`${where}.ready takes one of path, log or grpc, got ${kinds.join(", ")}`);
    checkKeys(ready, [kinds[0]!], `${where}.ready.`, parent);
    if (ready && "grpc" in ready && ready.grpc !== true) fail(`${where}.ready.grpc must be true`);
    if (ready && "path" in ready && !(typeof ready.path === "string" && ready.path.startsWith("/"))) fail(`${where}.ready.path must start with "/", got ${JSON.stringify(ready.path)}`);
  };
  const checkEnv = (env: unknown, where: string) => {
    if (env === undefined) return;
    if (!env || typeof env !== "object" || Array.isArray(env)) fail(`${where} maps variable names to values, e.g. { NODE_ENV: test }, got ${JSON.stringify(env)}`);
    for (const [k, v] of Object.entries(env as object)) {
      if (!["string", "number", "boolean"].includes(typeof v)) fail(`${where}.${k} must be a string, a number or true/false, got ${JSON.stringify(v)}`);
    }
  };
  checkEnv(opts.app.env, "app.env");
  for (const [name, s] of Object.entries(opts.services ?? {})) checkEnv(s?.env, `services.${name}.env`);
  for (const [name, c] of Object.entries(opts.containers ?? {})) checkEnv(c?.env, `containers.${name}.env`);
  checkReady(opts.app.ready, "app");
  const checkTimeout = (v: unknown, where: string) => {
    if (v !== undefined && !(typeof v === "number" && v > 0)) fail(`${where} must be a positive number of milliseconds, got ${JSON.stringify(v)}`);
  };
  checkTimeout(opts.app.readyTimeout, "app.readyTimeout");
  if (opts.http !== undefined) {
    if (!opts.http || typeof opts.http !== "object" || Array.isArray(opts.http)) fail(`http must be { headers, timeout, follow }, got ${JSON.stringify(opts.http)}`);
    checkKeys(opts.http, HTTP_KEYS, "http.");
    checkTimeout(opts.http.timeout, "http.timeout");
    if (opts.http.follow !== undefined && typeof opts.http.follow !== "boolean") fail(`http.follow must be true or false, got ${JSON.stringify(opts.http.follow)}`);
    const headers = opts.http.headers;
    if (headers !== undefined && (!headers || typeof headers !== "object" || Array.isArray(headers) || Object.values(headers).some((v) => typeof v !== "string"))) {
      fail('http.headers maps header names to strings, e.g. { accept: "application/json" }');
    }
  }
  if (opts.app.scope !== undefined && opts.app.scope !== "file" && opts.app.scope !== "worker") fail(`app.scope must be "file" or "worker", got ${JSON.stringify(opts.app.scope)}`);
  const checkBuild = (build: unknown, where: string) => {
    if (build !== undefined && (typeof build !== "string" || !build.trim())) fail(`${where}.build must be a command, e.g. "npm run build"`);
  };
  checkBuild(opts.app.build, "app");
  const checkLifecycle = (p: Partial<AppOptions>, where: string) => {
    if (p.restart !== undefined && p.restart !== "never" && p.restart !== "scenario") fail(`${where}.restart must be "never" or "scenario", got ${JSON.stringify(p.restart)}`);
    for (const key of ["reset", "idle"] as const) {
      const hook = p[key];
      if (hook === undefined) continue;
      if (!hook || typeof hook !== "object" || Array.isArray(hook)) fail(`${where}.${key} must be { path }, e.g. { path: "/__test/${key}" }`);
      checkKeys(hook, HOOK_KEYS, `${where}.${key}.`);
      // Not just startsWith("/"): "//host/x" and "/\\host" resolve to another host.
      if (typeof hook.path !== "string" || !/^\/(?![/\\])[^\s\\]*$/.test(hook.path)) fail(`${where}.${key}.path must be a path on the app starting with "/" (no "//", backslash or spaces), got ${JSON.stringify(hook.path)}`);
      if (hook.method !== undefined && !(typeof hook.method === "string" && ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(hook.method.toUpperCase()))) fail(`${where}.${key}.method must be GET, POST, PUT, PATCH, DELETE or HEAD, got ${JSON.stringify(hook.method)}`);
      if (hook.timeout !== undefined && !(Number.isInteger(hook.timeout) && hook.timeout >= 1 && hook.timeout <= 600_000)) fail(`${where}.${key}.timeout must be between 1 and 600000 milliseconds, got ${JSON.stringify(hook.timeout)}`);
    }
  };
  checkLifecycle(opts.app, "app");
  for (const [name, s] of Object.entries(opts.services ?? {})) {
    if (!/^[\w-]+$/.test(name)) fail(`service name "${name}" may only contain letters, digits, "_" and "-"`);
    if (!s || typeof s.command !== "string" || !s.command.trim()) fail(`services.${name}.command is required`);
    checkReady(s.ready, `services.${name}`);
    checkTimeout(s.readyTimeout, `services.${name}.readyTimeout`);
    checkBuild(s.build, `services.${name}`);
    checkLifecycle(s, `services.${name}`);
  }
  for (const [name, c] of Object.entries(opts.containers ?? {})) {
    if (!/^[\w-]+$/.test(name)) fail(`container name "${name}" may only contain letters, digits, "_" and "-"`);
    if (!c || typeof c.image !== "string" || !c.image) fail(`containers.${name}.image is required, e.g. "redis:8-alpine"`);
    if (!Number.isInteger(c.port) || c.port <= 0) fail(`containers.${name}.port must be the port the service listens on inside the container, e.g. 6379`);
    for (const key of ["command", "reset"] as const) {
      const v = c[key];
      if (v !== undefined && !(Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string"))) fail(`containers.${name}.${key} must be a list of strings, e.g. ["redis-cli", "FLUSHALL"]`);
    }
    const ready = c.ready as unknown;
    if (ready !== undefined) {
      if (!isMapping(ready)) fail(`containers.${name}.ready must be { log }, e.g. { log: "Ready to accept connections" }, got ${JSON.stringify(ready)}`);
      checkKeys(ready, CONTAINER_READY_KEYS, `containers.${name}.ready.`);
      const log = (ready as { log?: unknown }).log;
      if (!((typeof log === "string" && log) || log instanceof RegExp)) fail(`containers.${name}.ready.log must be text the container logs once it is ready, e.g. "Ready to accept connections", got ${JSON.stringify(log)}`);
    }
  }
  if (opts.timeout !== undefined && !(Number.isInteger(opts.timeout) && opts.timeout >= 1)) fail(`timeout must be a positive whole number of milliseconds, got ${JSON.stringify(opts.timeout)}`);
  if (opts.workers !== undefined && !(Number.isInteger(opts.workers) && opts.workers >= 1)) fail(`workers must be a positive whole number, got ${JSON.stringify(opts.workers)}`);
  if (opts.offline !== undefined && typeof opts.offline !== "boolean") fail(`offline must be true or false, got ${JSON.stringify(opts.offline)}`);
  const network = opts.network;
  if (network !== undefined) {
    if (!network || typeof network !== "object" || Array.isArray(network)) fail(`network must be { proxy, noProxy, ca }, got ${JSON.stringify(network)}`);
    checkKeys(network, NETWORK_KEYS, "network.");
    const { proxy, noProxy, ca } = network;
    if (proxy !== undefined && proxy !== false && !(typeof proxy === "string" && /^https?:\/\/[^/]/.test(proxy))) {
      fail(`network.proxy must be an http(s) URL such as http://proxy.example.com:8080 (credentials as http://user:password@host:port), or false to connect directly; got ${JSON.stringify(typeof proxy === "string" ? proxy.replace(/\/\/([^:/@]*):[^/]*@/, "//$1:***@") : proxy)}`);
    }
    if (noProxy !== undefined && !(Array.isArray(noProxy) && noProxy.every((h) => typeof h === "string" && h.trim()))) fail(`network.noProxy must be a list of hosts, domains or CIDR ranges, e.g. [internal.example.com, .corp.example.com, 10.0.0.0/8], got ${JSON.stringify(noProxy)}`);
    if (ca !== undefined && !(Array.isArray(ca) && ca.every((f) => typeof f === "string" && f.trim()))) fail(`network.ca must be a list of CA certificate files (PEM or DER), e.g. [certs/corp-root.pem], got ${JSON.stringify(ca)}`);
  }
  if (opts.strictStubs !== undefined && typeof opts.strictStubs !== "boolean") fail(`strictStubs must be true or false, got ${JSON.stringify(opts.strictStubs)}`);
  if (opts.mail !== undefined && typeof opts.mail !== "boolean") fail(`mail must be true or false, got ${JSON.stringify(opts.mail)}`);
  if (opts.auth !== undefined && typeof opts.auth !== "boolean") {
    if (!opts.auth || typeof opts.auth !== "object" || Array.isArray(opts.auth)) fail(`auth must be true or { audience, claims }, got ${JSON.stringify(opts.auth)}`);
    checkKeys(opts.auth, AUTH_KEYS, "auth.");
    if (opts.auth.audience !== undefined && typeof opts.auth.audience !== "string") fail("auth.audience must be a string");
    if (opts.auth.claims !== undefined && (!opts.auth.claims || typeof opts.auth.claims !== "object" || Array.isArray(opts.auth.claims))) fail("auth.claims must be a mapping of claim names to values");
  }
  const browser = opts.browser as unknown;
  if (browser !== undefined) {
    if (!isMapping(browser)) fail(`browser must be { url, name, headless, screenshots }, got ${JSON.stringify(browser)}`);
    checkKeys(browser, BROWSER_KEYS, "browser.");
    const b = browser as BrowserOptions;
    if (b.url !== undefined && !(typeof b.url === "string" && /^(https?:\/\/|\{\{)/.test(b.url))) fail(`browser.url must be an http(s) URL or a placeholder such as "{{service.web}}", got ${JSON.stringify(b.url)}`);
    if (b.name !== undefined && !BROWSER_NAMES.includes(b.name)) fail(`browser.name must be "chromium", "firefox" or "webkit", got ${JSON.stringify(b.name)}`);
    if (b.headless !== undefined && typeof b.headless !== "boolean") fail(`browser.headless must be true or false, got ${JSON.stringify(b.headless)}`);
    if (b.screenshots !== undefined && b.screenshots !== false && !(typeof b.screenshots === "string" && b.screenshots.trim())) fail(`browser.screenshots must be a directory or false, got ${JSON.stringify(b.screenshots)}`);
  }
  const dbOpts = opts.db === false ? undefined : opts.db;
  const engine = dbOpts?.engine;
  if (engine !== undefined && engine !== "postgres" && engine !== "mysql" && engine !== "mssql" && engine !== "sqlite") fail(`db.engine must be "postgres", "mysql", "mssql" or "sqlite", got ${JSON.stringify(engine)}`);
  if (dbOpts?.acceptEula !== undefined && typeof dbOpts.acceptEula !== "boolean") fail(`db.acceptEula must be true or false, got ${JSON.stringify(dbOpts.acceptEula)}`);
  // From the config only: SLICETEST_DATABASE_URL serves a whole CI job, and the runtime refuses what doesn't fit it.
  const inferred = engine ?? engineOfUrl(dbOpts?.url ?? "");
  if (dbOpts?.acceptEula !== undefined && inferred !== "mssql") fail(`db.acceptEula is for the SQL Server container (db.engine: mssql); it doesn't apply to ${inferred}`);
  if (dbOpts?.ignoreChanges !== undefined && !(Array.isArray(dbOpts.ignoreChanges) && dbOpts.ignoreChanges.every((c) => typeof c === "string" && c && !c.startsWith(".")))) {
    fail(`db.ignoreChanges must be a list of columns or tables, e.g. [updated_at, orders.synced_at, sessions.*], got ${JSON.stringify(dbOpts.ignoreChanges)}`);
  }
  if (dbOpts?.factory !== undefined) {
    const factory = dbOpts.factory as unknown;
    if (!factory || typeof factory !== "object" || Array.isArray(factory)) fail(`db.factory must be { epoch }, got ${JSON.stringify(factory)}`);
    checkKeys(factory, FACTORY_KEYS, "db.factory.");
    const epoch = (factory as { epoch?: unknown }).epoch;
    if (epoch !== undefined && !(typeof epoch === "string" && epochOf(epoch) !== undefined)) fail(`db.factory.epoch must be "now" or a date such as 2026-06-01 or 2026-06-01T09:00:00Z, got ${JSON.stringify(epoch)}`);
  }
  if (dbOpts?.queries !== undefined && typeof dbOpts!.queries !== "boolean") fail(`db.queries must be true or false, got ${JSON.stringify(dbOpts!.queries)}`);
  if (dbOpts?.neon !== undefined && typeof dbOpts.neon !== "boolean") fail(`db.neon must be true or false, got ${JSON.stringify(dbOpts.neon)}`);
  if (dbOpts?.neon && (engine === "mysql" || engine === "mssql" || engine === "sqlite")) fail("db.neon is Neon's protocol for Postgres; it doesn't apply to " + engine);
  if (inferred === "mssql" && dbOpts?.queries) fail("db.queries reads the Postgres and MySQL protocols; SQL Server's (TDS) isn't read yet. Remove db.queries");
  if (engine === "sqlite" && dbOpts?.queries) fail("db.queries needs a database server (postgres or mysql): an SQLite app opens the file directly, so there is no connection to read");
  const server = dbOpts?.server;
  if (server !== undefined) {
    if (!SERVERS.includes(server)) fail(`db.server must be "auto", "container" or "local", got ${JSON.stringify(server)}`);
    if (engine === "sqlite") fail("db.server doesn't apply to sqlite: there is no server, slicetest opens the database files itself");
    if (dbOpts?.url) fail("db.server doesn't apply with db.url: slicetest starts no server then. Remove one of them");
    if (server === "local" && (engine === "mysql" || engine === "mssql")) fail(`db.server "local" starts PostgreSQL from its installed binaries; for ${engine}, use a container or db.url`);
  }
  if (engine === "sqlite" && dbOpts?.url) fail("db.url doesn't apply to sqlite: slicetest creates the database files itself and passes them to the app as {{db.url}} / {{db.path}}");
  const seed = dbOpts?.seed;
  if (seed !== undefined && !(typeof seed === "string" ? seed : Array.isArray(seed) && seed.length > 0 && seed.every((f) => typeof f === "string" && f))) {
    fail(`db.seed must be a file (SQL, YAML or JSON) or a list of them, e.g. seed.sql, got ${JSON.stringify(seed)}`);
  }
  const migrate = dbOpts?.migrate;
  if (migrate) {
    const keys = Object.keys(migrate).filter((k) => ["atlas", "sql", "command"].includes(k));
    if (keys.length !== 1) fail(`db.migrate takes exactly one of atlas / sql / command, got ${keys.join(", ") || "none"}`);
    const kind = keys[0] as keyof typeof MIGRATE_KEYS;
    const m = migrate as Record<string, unknown>;
    if (m.env !== undefined && kind !== "command") fail("db.migrate.env is for a migration `command`; atlas and sql get the database URL themselves");
    if (m.inputs !== undefined && kind !== "command") fail("db.migrate.inputs is for a migration `command`; atlas and sql are cached by their own files");
    checkKeys(m, MIGRATE_KEYS[kind], "db.migrate.");
    if (kind === "atlas") {
      if (!isMapping(m.atlas)) fail(`db.migrate.atlas must be { dir }, e.g. { dir: "file://migrations" }, got ${JSON.stringify(m.atlas)}`);
      checkKeys(m.atlas, ATLAS_KEYS, "db.migrate.atlas.");
      const dir = (m.atlas as { dir?: unknown }).dir;
      if (typeof dir !== "string" || !dir) fail(`db.migrate.atlas.dir must be the migration directory, e.g. "file://migrations", got ${JSON.stringify(dir)}`);
    }
    if (kind === "sql" && (typeof m.sql !== "string" || !m.sql)) fail(`db.migrate.sql must be a SQL file or a directory of them, got ${JSON.stringify(m.sql)}`);
    if (kind === "command") {
      if (typeof m.command !== "string" || !m.command.trim()) fail(`db.migrate.command must be a command, e.g. "npx prisma migrate deploy", got ${JSON.stringify(m.command)}`);
      if (m.inputs !== undefined && !(Array.isArray(m.inputs) && m.inputs.every((i) => typeof i === "string" && i))) fail(`db.migrate.inputs must be a list of files or directories, e.g. ["prisma/migrations"], got ${JSON.stringify(m.inputs)}`);
      checkEnv(m.env, "db.migrate.env");
    }
  }
  const oas = opts.openapi;
  if (oas !== undefined) {
    if (isMapping(oas)) checkKeys(oas, OPENAPI_KEYS, "openapi.");
    const spec = typeof oas === "object" && oas ? oas.spec : oas;
    const fromApp = typeof oas === "object" && oas ? oas.fromApp : undefined;
    if (fromApp !== undefined) {
      if (spec !== undefined) fail("openapi takes either spec (a file) or fromApp (a path the app serves its spec at), not both");
      if (typeof fromApp !== "string" || !fromApp.startsWith("/")) fail(`openapi.fromApp must be a path on the app such as "/v3/api-docs", got ${JSON.stringify(fromApp)}`);
    } else if (typeof spec !== "string" || !spec) fail('openapi must be the path of an OpenAPI file, or { spec, minCoverage }, or { fromApp: "/v3/api-docs" }');
    const min = typeof oas === "object" ? oas.minCoverage : undefined;
    if (min !== undefined && !(typeof min === "number" && min >= 0 && min <= 100)) fail("openapi.minCoverage must be a percentage between 0 and 100");
    const report = typeof oas === "object" ? oas.report : undefined;
    if (report !== undefined && report !== "summary" && report !== "full") fail(`openapi.report must be "summary" or "full", got ${JSON.stringify(report)}`);
  }
  const checkProto = (p: unknown, where: string) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) fail(`${where} must be { proto, include }, e.g. { proto: "protos/billing/v1/billing.proto" }`);
    const { proto, include } = p as ProtoOptions;
    if (!(typeof proto === "string" ? proto : Array.isArray(proto) && proto.length > 0 && proto.every((f) => typeof f === "string" && f))) fail(`${where}.proto must be a .proto file or a list of them, got ${JSON.stringify(proto)}`);
    if (include !== undefined && !(Array.isArray(include) && include.every((d) => typeof d === "string" && d))) fail(`${where}.include must be a list of directories, e.g. ["protos"], got ${JSON.stringify(include)}`);
  };
  if (opts.grpc !== undefined) {
    checkProto(opts.grpc, "grpc");
    if (opts.grpc.separatePort !== undefined && typeof opts.grpc.separatePort !== "boolean") fail(`grpc.separatePort must be true or false, got ${JSON.stringify(opts.grpc.separatePort)}`);
    const min = opts.grpc.minCoverage;
    if (min !== undefined && !(typeof min === "number" && min >= 0 && min <= 100)) fail("grpc.minCoverage must be a percentage between 0 and 100");
  }
  for (const s of opts.stubs ?? []) {
    if (typeof s !== "string" && (!s || typeof s.name !== "string")) fail(`each stub must be a name or { name, openapi }, got ${JSON.stringify(s)}`);
    if (typeof s === "object" && s.grpc !== undefined) {
      checkProto(s.grpc, `stubs.${s.name}.grpc`);
      if (s.openapi !== undefined) fail(`stub "${s.name}": a stub is either gRPC (grpc) or HTTP (openapi), not both`);
    }
    if (typeof s === "object" && s.autoReply && !s.openapi && !s.grpc) fail(`stub "${s.name}": autoReply needs an openapi spec (or a grpc .proto) to answer from`);
    if (typeof s === "object" && s.upstream !== undefined && !/^https?:\/\/[^/]/.test(s.upstream)) fail(`stub "${s.name}": upstream must be an http(s) URL, got ${JSON.stringify(s.upstream)}`);
    if (typeof s === "object" && s.recordings !== undefined && !s.upstream) fail(`stub "${s.name}": recordings needs an upstream to record from`);
    if (typeof s === "object" && s.hosts !== undefined) {
      if (!Array.isArray(s.hosts) || s.hosts.length === 0) fail(`stub "${s.name}": hosts must be a list of host names, e.g. ["api.github.com"]`);
      for (const h of s.hosts) {
        if (typeof h !== "string" || !/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$|^[a-z0-9-]+$/i.test(h)) {
          fail(`stub "${s.name}": hosts takes host names (or *.domain for every subdomain), no scheme, port or path; got ${JSON.stringify(h)}`);
        }
        if (["localhost", "127.0.0.1"].includes(h.toLowerCase())) fail(`stub "${s.name}": ${h} can't be intercepted; point the app at {{stub.${s.name}}} instead`);
      }
    }
  }
  const seen = new Map<string, string>();
  for (const s of opts.stubs ?? []) {
    if (typeof s !== "object") continue;
    for (const h of s.hosts ?? []) {
      const other = seen.get(h.toLowerCase());
      if (other) fail(`host ${h} is intercepted by both stub "${other}" and stub "${s.name}"`);
      seen.set(h.toLowerCase(), s.name);
    }
  }
  const stubs = (opts.stubs ?? []).map(stubName);
  for (const name of stubs) {
    if (!/^[\w-]+$/.test(name)) fail(`stub name "${name}" may only contain letters, digits, "_" and "-"`);
  }
  const dup = stubs.find((n, i) => stubs.indexOf(n) !== i);
  if (dup) fail(`stub "${dup}" is declared twice`);
}

function stubName(s: string | { name: string }) {
  return typeof s === "string" ? s : s.name;
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `db.seed` as a list of files, in the order they run. */
export function seedFiles(seed: string | string[] | undefined) {
  return seed === undefined ? [] : Array.isArray(seed) ? seed : [seed];
}
