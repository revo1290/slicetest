import path from "node:path";
import { App, freePort, usesApp } from "../environment/app.js";
import { Dependency } from "../environment/containers.js";
import { seedFiles, type ResolvedOptions, type ResolvedProcess } from "../config/config.js";
import { connectionVars } from "../database/connection.js";
import { countRows, Db, noDatabase } from "../database/db.js";
import { engineFor } from "../database/drivers/index.js";
import { NEON_DOMAIN, NeonEndpoint, neonUrl } from "../database/neon.js";
import { QueryLog } from "../database/query-log.js";
import { lookupHost } from "../network/host-routing.js";
import { Interceptor } from "../network/intercept.js";
import { machineNetwork, needsNetwork } from "../network/network.js";
import { ProtoSchema } from "../protocols/grpc.js";
import { OpenApiSpec } from "../protocols/openapi.js";
import { Redactor } from "../reporting/redact.js";
import { Issuer } from "../stubs/auth.js";
import { Mailbox } from "../stubs/mail.js";
import { Recorder } from "../stubs/recording.js";
import { Stub } from "../stubs/stub.js";
import { blockedHint, ensureWorkerDatabase, fetchAppSpec, noteStartupRows, rowsWrittenAtStartup, wireFallbacks } from "./startup.js";
import type { Specs } from "./stub-checks.js";

/** Where a worker finds what the run set up for it, and where it leaves what it gathered. */
export interface SharedDirs {
  adminUrl: string;
  template: string;
  prefix: string;
  coverageDir?: string;
  recordDir?: string;
  usageDir?: string;
  grpcCoverageDir?: string;
  startupDir?: string;
}

/** The database, stubs, containers and processes of one test file, started and not yet in use. */
export interface Environment {
  app: App;
  services: Map<string, App>;
  db: Db;
  stubs: Map<string, Stub>;
  /** The options with the proxy settings added to every process, when there is a proxy. */
  opts: ResolvedOptions;
  vars: Record<string, string>;
  specs: Specs;
  recorders: Map<string, Recorder>;
  containers: Map<string, Dependency>;
  mailbox?: Mailbox;
  issuer?: Issuer;
  queryLog?: QueryLog;
  interceptor?: Interceptor;
  neon?: NeonEndpoint;
  /** Said at the start-up: rows the app wrote while booting. */
  notice?: string;
  /** Stops everything started, for when what comes next fails. */
  teardown(error: unknown): Promise<void>;
}

/** `{{app.url}}` and `{{app.port}}`, for services started after the app and for `browser.url`. */
export function appVars(app: App) {
  return { "app.url": app.url, "app.port": String(app.port) };
}

export async function startEnvironment(opts: ResolvedOptions, shared: SharedDirs): Promise<Environment> {
  const engine = opts.db.none ? undefined : await engineFor(opts);
  const url = engine ? await ensureWorkerDatabase(engine, shared.adminUrl, shared.template, shared.prefix) : "";
  const stubs = new Map<string, Stub>();
  const recorders = new Map<string, Recorder>();
  const containers = new Map<string, Dependency>();
  const services = new Map<string, App>();
  const processes: App[] = [];
  let db: Db | undefined;
  let mailbox: Mailbox | undefined;
  let issuer: Issuer | undefined;
  let queryLog: QueryLog | undefined;
  let interceptor: Interceptor | undefined;
  let neon: NeonEndpoint | undefined;
  // Also used by the caller, when what it builds from the environment fails.
  const teardown = async (e: unknown) => {
    for (const proc of processes.reverse()) await proc.stop();
    await db?.close();
    await Promise.all([...stubs.values()].map((s) => s.close()));
    for (const r of recorders.values()) r.close();
    await Promise.allSettled([...containers.values()].map((c) => c.stop()));
    await mailbox?.close();
    await issuer?.close();
    await queryLog?.close();
    if (interceptor?.blocked.size && e instanceof Error) e.message += `\n${blockedHint([...interceptor.blocked])}`;
    await interceptor?.close();
    await neon?.close();
  };
  try {
    // Loaded first: a broken spec should fail before anything is started.
    const specs = {
      app: opts.openapi.app ? await OpenApiSpec.load(path.resolve(opts.root, opts.openapi.app), opts.openapi.app) : undefined,
      stubs: new Map<string, OpenApiSpec>(),
      grpcApp: opts.grpc.app ? await ProtoSchema.load(opts.grpc.app.proto, opts.grpc.app.include, opts.root, "grpc.proto") : undefined,
    };
    for (const [name, file] of Object.entries(opts.openapi.stubs)) specs.stubs.set(name, await OpenApiSpec.load(path.resolve(opts.root, file), file));
    const protos = new Map<string, ProtoSchema>();
    for (const [name, p] of Object.entries(opts.grpc.stubs)) protos.set(name, await ProtoSchema.load(p.proto, p.include, opts.root, `stubs.${name}.grpc.proto`));
    for (const name of opts.stubs) stubs.set(name, await Stub.start(name, { proto: protos.get(name) }));
    const network = needsNetwork(opts) ? await machineNetwork(opts.root, opts.network) : undefined;
    for (const [name, r] of Object.entries(opts.recordings)) recorders.set(name, await Recorder.load(name, path.resolve(opts.root, r.file), r.upstream, r.record, network, Redactor.from(opts.redact)));
    const clerk = opts.auth ? lookupHost(new Map(Object.entries(opts.intercept)), "api.clerk.com") : undefined;
    // The issuer starts further down; it is there by the time the app asks for its keys.
    wireFallbacks(stubs, recorders, opts.openapi.autoReply, specs.stubs, clerk ? { stub: clerk, keys: () => issuer!.jwks } : undefined);
    db = engine
      ? await Db.connect(await engine.driver(url), url, {
          schemas: opts.db.schemas,
          keep: opts.db.keep,
          ignoreChanges: opts.db.ignoreChanges,
          epoch: opts.db.factory?.epoch,
          seedFiles: seedFiles(opts.db.seed).map((f) => path.resolve(opts.root, f)),
        })
      : noDatabase();
    // Taken before anything starts: a row the app writes while booting is what the first reset would empty without a word.
    const rowsBefore = engine ? await countRows(db).catch(() => undefined) : undefined;
    const started = await Promise.allSettled(Object.entries(opts.containers).map(async ([name, c]) => containers.set(name, await Dependency.start(name, c))));
    const failed = started.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    const vars: Record<string, string> = engine ? { "db.url": url } : {};
    if (engine && opts.db.queries && engine.name !== "sqlite") {
      const u = new URL(url);
      queryLog = await QueryLog.start(engine.name as "postgres" | "mysql", { host: u.hostname, port: Number(u.port || (engine.name === "mysql" ? 3306 : 5432)) });
      vars["db.url"] = queryLog.proxyUrl(url);
      db.attachQueryLog(queryLog);
    }
    if (engine?.name === "sqlite") vars["db.path"] = (await import("../database/drivers/sqlite.js")).sqlitePath(url);
    if (engine) Object.assign(vars, connectionVars(engine.name, vars["db.url"]!, vars["db.path"]));
    if (opts.db.neon) {
      // Queries the app sends to Neon's HTTP API run on the worker database (through the db.queries proxy, if on).
      neon = await NeonEndpoint.start(vars["db.url"]!);
      vars["db.url"] = neonUrl(url);
    }
    if (opts.mail) {
      mailbox = await Mailbox.start();
      Object.assign(vars, { "mail.host": mailbox.host, "mail.port": String(mailbox.port), "mail.url": mailbox.url });
    }
    if (opts.auth) {
      issuer = await Issuer.start(opts.auth);
      Object.assign(vars, { "auth.issuer": issuer.url, "auth.jwks": issuer.jwksUrl, "auth.audience": issuer.audience, "auth.publicKey": issuer.publicKeyPem });
    }
    for (const [name, c] of containers) {
      vars[`container.${name}`] = c.address;
      vars[`container.${name}.host`] = c.host;
      vars[`container.${name}.port`] = String(c.port);
    }
    for (const [name, stub] of stubs) vars[`stub.${name}`] = stub.url;
    if (opts.grpc.app?.separatePort) vars["app.grpcPort"] = String(await freePort());
    if (network && (Object.keys(opts.intercept).length > 0 || opts.offline || neon)) {
      const routes = new Map<string, import("../network/intercept.js").Route>(Object.entries(opts.intercept).map(([host, name]) => {
        const stub = stubs.get(name)!;
        return [host, { attach: (s: import("node:net").Socket) => stub.attach(s), port: stub.port, h2: !!stub.proto }];
      }));
      if (neon) {
        const endpoint = neon;
        routes.set(`*.${NEON_DOMAIN}`, { attach: (s) => endpoint.attach(s), port: endpoint.port });
      }
      interceptor = await Interceptor.start(routes, network);
      interceptor.offline = opts.offline;
      Object.assign(vars, { "proxy.url": interceptor.url, "proxy.ca": interceptor.files.ca, "proxy.bundle": interceptor.files.bundle, "proxy.truststore": interceptor.files.trustStore });
      // Every process gets the proxy settings; a key in its own `env` still wins.
      const baseEnv = interceptor.env();
      opts = { ...opts, app: { ...opts.app, baseEnv }, services: Object.fromEntries(Object.entries(opts.services).map(([n, s]) => [n, { ...s, baseEnv }])) };
    }
    const startService = async (name: string, service: ResolvedProcess) => {
      const started = await App.start(service, opts.root, vars, `service.${name}`);
      processes.push(started);
      services.set(name, started);
      vars[`service.${name}`] = started.url;
      vars[`service.${name}.port`] = String(started.port);
    };
    const all = Object.entries(opts.services);
    for (const [name, service] of all) if (!usesApp(service)) await startService(name, service);
    const app = await App.start(opts.app, opts.root, vars);
    processes.push(app);
    Object.assign(vars, appVars(app));
    // A frontend that proxies to {{app.url}} has to wait for the app's port.
    for (const [name, service] of all) if (usesApp(service)) await startService(name, service);
    let notice: string | undefined;
    if (db && rowsBefore) {
      // A notice only: a count that fails here is not a reason to stop the run.
      const rows = await countRows(db).then((after) => rowsWrittenAtStartup(rowsBefore, after), () => []);
      notice = await noteStartupRows(rows, shared.startupDir);
    }
    if (opts.openapi.fromApp) specs.app = await fetchAppSpec(app.url, opts.openapi.fromApp, shared.coverageDir);
    return { app, services, db, stubs, opts, vars, specs, recorders, containers, mailbox, issuer, queryLog, interceptor, neon, notice, teardown };
  } catch (e) {
    await teardown(e);
    throw e;
  }
}
