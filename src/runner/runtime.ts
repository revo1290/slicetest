import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { App, freePort, interpolate, usesApp } from "../environment/app.js";
import { Issuer } from "../stubs/auth.js";
import { seedFiles, type ResolvedOptions, type ResolvedProcess } from "../config/config.js";
import { Dependency } from "../environment/containers.js";
import { summarizeHosts } from "../network/host-routing.js";
import { collapseRepeats, formatGrpcCall, formatStubCall } from "../reporting/call-format.js";
import { callHook, pollIdle, probeIdle } from "./hooks.js";
import { StubChecks, type Specs } from "./stub-checks.js";
import { blockedHint, ensureWorkerDatabase, fetchAppSpec, noteStartupRows, rowsWrittenAtStartup, wireFallbacks } from "./startup.js";
import { connectionVars } from "../database/connection.js";
import { countRows, Db, observeDbChanges, formatChanges, noDatabase } from "../database/db.js";
import { diagramPage, failureDiagram, sequenceDiagram } from "../reporting/diagram.js";
import { appendSummary } from "../reporting/ci.js";
import { buildActivity, buildEvents, clip, recordMail, writeRecord, type ReportStep, type ScenarioRecord } from "../reporting/report.js";
import { engineFor } from "../database/drivers/index.js";
import { formatHistory, HttpClient, type HttpResponse } from "../protocols/http.js";
import { Interceptor } from "../network/intercept.js";
import { machineNetwork, needsNetwork } from "../network/network.js";
import { Mailbox } from "../stubs/mail.js";
import { NEON_DOMAIN, NeonEndpoint, neonUrl } from "../database/neon.js";
import { OpenApiSpec } from "../protocols/openapi.js";
import { QueryLog } from "../database/query-log.js";
import { Redactor, setActiveRedactor } from "../reporting/redact.js";
import { Recorder } from "../stubs/recording.js";
import type { RequestReport } from "../reporting/session-report.js";
import { Stub } from "../stubs/stub.js";
import { ProtoSchema } from "../protocols/grpc.js";
import { GrpcClient } from "../protocols/grpc-client.js";
import { buildTrace, mask, redactTrace, type MaskOptions, type Trace } from "../reporting/trace.js";

export interface ScenarioContext {
  http: HttpClient;
  db: Db;
  stub: (name: string) => Stub;
  app: App;
  /** A process from the `services` option: its `url`, `logs()` and `waitForLog()`. */
  service: (name: string) => App;
  /** A container from the `containers` option: its `host`, `port`, `address` and `exec()`. */
  container: (name: string) => Dependency;
  /**
   * What the scenario did so far: requests to the app, calls to stubs and database changes,
   * with timestamps and UUIDs masked. `expect(await trace()).toMatchSnapshot()`.
   */
  trace: (opts?: MaskOptions) => Promise<Trace>;
  /** The scenario so far as a Mermaid sequence diagram: requests, stub calls, mail and changed tables. */
  diagram: () => Promise<string>;
  /** Mail the app sent during the scenario. Needs `mail: true` in the config. */
  mail: Mailbox;
  /** The OpenID Connect issuer the app trusts: `auth.token(claims)`. Needs `auth` in the config. */
  auth: Issuer;
  /** Calls the app's gRPC methods: `await grpc.call("orders.v1.Orders/PlaceOrder", { ... })`. Needs `grpc` in the config. */
  grpc: GrpcClient;
}

/** Where the scenario's records stood at one moment, for `since()`. */
export interface RuntimeMark {
  calls: Map<string, number>;
  grpc: number;
  errors: Map<string, number>;
  contract: number;
  logs: Map<App, number>;
  queries?: number;
  mail: number;
  passed: Set<string>;
  blocked: Set<string>;
}

/** A part another entry point adds to the runtime (`slicetest/browser`'s browser), kept out of the Runtime's types. */
export interface RuntimeExtension {
  /** Before each scenario, after the reset and the restarts. */
  beforeScenario?(): void | Promise<void>;
  /** A section for a failed scenario's output, or nothing. */
  diagnostics?(): string | undefined;
  stop?(): Promise<void>;
}

/** Everything one test file needs: its own database, stub servers and app process. */
export class Runtime {
  #http: HttpClient;
  /** Responses from the app that don't match its OpenAPI spec, this scenario. */
  #contract: string[] = [];
  /** Documented responses seen in this file, for the run's coverage report. */
  #covered = new Set<string>();
  /** Operations of stubbed providers (with an `openapi` spec or a `.proto`) the app called, per stub, for the usage report. */
  #used = new Map<string, Set<string>>();
  /** `method status` of the app's gRPC methods the scenarios called, for the run's coverage report. */
  #grpcCovered = new Set<string>();
  #grpc?: GrpcClient;
  readonly redactor: Redactor;
  #checks: StubChecks;
  #report?: { t0: number; steps: ReportStep[]; active: boolean };
  #extensions = new Map<symbol, RuntimeExtension>();

  private constructor(
    public app: App,
    readonly services: Map<string, App>,
    readonly db: Db,
    readonly stubs: Map<string, Stub>,
    private readonly opts: ResolvedOptions,
    private readonly vars: Record<string, string>,
    private readonly specs: Specs,
    private readonly coverageDir?: string,
    private readonly recorders = new Map<string, Recorder>(),
    private readonly recordDir?: string,
    readonly containers = new Map<string, Dependency>(),
    readonly mailbox?: Mailbox,
    readonly issuer?: Issuer,
    readonly queryLog?: QueryLog,
    readonly interceptor?: Interceptor,
    readonly neon?: NeonEndpoint,
  ) {
    this.redactor = Redactor.from(opts.redact);
    this.#checks = new StubChecks(stubs, specs, recorders);
    setActiveRedactor(this.redactor);
    this.#http = this.#client();
    if (specs.grpcApp) {
      this.#grpc = new GrpcClient(this.#grpcAddress(), specs.grpcApp);
      if (process.env.SLICETEST_REPORT) {
        const call = this.#grpc.call.bind(this.#grpc);
        this.#grpc.call = (method, ...args) => this.reportStep(() => `gRPC ${method}`, undefined, () => call(method, ...args));
      }
      this.#grpc.onResponse((res) => {
        this.#grpcCovered.add(`${res.method} ${res.status}`);
        for (const p of res.problems) this.#contract.push(`gRPC ${res.method}: ${p}`);
      });
    }
  }

  /** Where the app serves gRPC: its own port, or `{{app.grpcPort}}`. */
  #grpcAddress() {
    return `127.0.0.1:${this.opts.grpc.app?.separatePort ? this.vars["app.grpcPort"] : this.app.port}`;
  }

  #client() {
    const http = new HttpClient(this.app.url, this.opts.http);
    if (process.env.SLICETEST_REPORT) {
      const request = http.request.bind(http);
      http.request = (method, url, ...args) => this.reportStep(() => `${method.toUpperCase()} ${url}`, undefined, () => request(method, url, ...args));
    }
    // The scenario's own requests to an intercepted host go to its stub; a gRPC stub isn't an HTTP server.
    for (const [host, name] of Object.entries(this.opts.intercept)) if (!this.stubs.get(name)!.proto) http.intercept(host, this.stubs.get(name)!.url);
    const spec = this.specs.app;
    if (spec) {
      http.onResponse((res) => {
        try {
          const path = res.url.split("?")[0]!;
          const key = spec.responseKey(res.method, path, res.status);
          if (key) this.#covered.add(key);
          this.#contract.push(...spec.checkResponse(res.method, path, message(res)));
        } catch (e) {
          this.#contract.push(`${res.method} ${res.url}: couldn't check against ${spec.file}: ${(e as Error).message}`);
        }
      });
    }
    return http;
  }

  get http() {
    return this.#http;
  }

  /** The resolved config this runtime was started with. */
  get options() {
    return this.opts;
  }

  static async start(opts: ResolvedOptions, shared: { adminUrl: string; template: string; prefix: string; coverageDir?: string; recordDir?: string; usageDir?: string; grpcCoverageDir?: string; startupDir?: string }) {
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
      const clerk = opts.auth ? opts.intercept["api.clerk.com"] : undefined;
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
      const runtime = new Runtime(app, services, db, stubs, opts, vars, specs, shared.coverageDir, recorders, shared.recordDir, containers, mailbox, issuer, queryLog, interceptor, neon);
      runtime.#usageDir = shared.usageDir;
      if (notice) runtime.notices.push(notice);
      runtime.grpcCoverageDir = shared.grpcCoverageDir;
      return runtime;
    } catch (e) {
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
      throw e;
    }
  }

  context(): ScenarioContext {
    const mailbox = this.mailbox;
    const issuer = this.issuer;
    const grpc = this.#grpc;
    return {
      http: this.http,
      db: this.db,
      app: this.app,
      stub: (name) => {
        const stub = this.stubs.get(name);
        if (!stub) {
          throw new Error(`slicetest: unknown stub "${name}". Declared stubs: ${[...this.stubs.keys()].join(", ") || "(none)"}`);
        }
        return stub;
      },
      service: (name) => {
        const service = this.services.get(name);
        if (!service) {
          throw new Error(`slicetest: unknown service "${name}". Declared services: ${[...this.services.keys()].join(", ") || "(none)"}`);
        }
        return service;
      },
      container: (name) => {
        const c = this.containers.get(name);
        if (!c) throw new Error(`slicetest: unknown container "${name}". Declared containers: ${[...this.containers.keys()].join(", ") || "(none)"}`);
        return c;
      },
      trace: async (opts) => mask(redactTrace(buildTrace(this.http.requests, this.stubs.values(), await this.db.changesSinceStart(), this.mailbox, grpc?.calls), this.redactor), opts),
      diagram: () => this.diagram(),
      get mail(): Mailbox {
        if (!mailbox) throw new Error("slicetest: mail is off. Add `mail: true` to the config and point the app's SMTP settings at {{mail.host}} / {{mail.port}}.");
        return mailbox;
      },
      get auth(): Issuer {
        if (!issuer) throw new Error("slicetest: auth is off. Add `auth: true` to the config and point the app's JWT settings at {{auth.issuer}} / {{auth.jwks}}.");
        return issuer;
      },
      get grpc(): GrpcClient {
        if (!grpc) throw new Error('slicetest: grpc is off. Add `grpc: { proto: "path/to/service.proto" }` to the config: the .proto files of the gRPC API the app serves.');
        return grpc;
      },
    };
  }

  /** The extension under `key`, created on first use; it lives as long as the runtime. */
  extension<T extends RuntimeExtension>(key: symbol, create: () => T): T {
    let ext = this.#extensions.get(key) as T | undefined;
    if (!ext) this.#extensions.set(key, (ext = create()));
    return ext;
  }

  /** A config value with its placeholders filled in (`{{app.url}}`, `{{service.web}}`, …); `where` names the key in errors. */
  placeholders(template: string, where: string) {
    return interpolate(template, this.vars, where);
  }

  /** Services that name the app start after it, and keep the app on its port when it restarts. */
  #afterApp(name: string) {
    return usesApp(this.opts.services[name]!);
  }

  /** The port a restarted app gets: its old one when a service was handed {{app.url}}, else a fresh one. */
  #appPort() {
    return Object.keys(this.opts.services).some((n) => this.#afterApp(n)) ? this.app.port : undefined;
  }

  /** The app and every service, for checks that apply to all of them. */
  #processes() {
    return [this.app, ...this.services.values()];
  }

  // Marked busy until afterScenario() sees `idle` answer 2xx, so a scenario that failed, or that Vitest
  // timed out mid-wait, leaves its processes flagged and the next scenario restarts them.
  #busy = new Set<App>();
  #queue: Promise<unknown> = Promise.resolve();

  /** Not concurrent: a scenario Vitest timed out leaves its beforeScenario() running, and a second would race it for `this.app`. */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #hooked(hook: "reset" | "idle") {
    const all = [
      { name: "app", proc: this.app, options: this.opts.app as ResolvedProcess },
      ...[...this.services].map(([n, proc]) => ({ name: `services.${n}`, proc, options: this.opts.services[n]! })),
    ];
    return all.filter((p) => p.options[hook] && !p.proc.exited);
  }

  /** Every busy process fails the scenario, not only the first, and each is flagged for a restart. */
  async #waitIdle(deadline?: number) {
    const hooked = this.#hooked("idle");
    const results = await Promise.allSettled(
      hooked.map(async ({ name, proc, options }) => {
        await pollIdle(proc, options.idle!, `${name}.idle`, deadline);
        this.#busy.delete(proc);
      }),
    );
    const failed = results.flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : []));
    if (failed.length > 0) throw new Error(failed.join("\n"));
  }

  #usageDir?: string;
  /** Said while starting; `session start` repeats it, as its app's output goes to a log. */
  readonly notices: string[] = [];
  grpcCoverageDir?: string;

  /** Note which provider operations the stubs were called for, before their calls are cleared. */
  #collectUsage() {
    for (const [name, stub] of this.stubs) {
      if (!stub.proto) continue;
      const used = this.#used.get(name) ?? new Set<string>();
      for (const call of stub.calls()) if (call.grpc && stub.proto.method(call.grpc.method)) used.add(call.grpc.method);
      if (used.size) this.#used.set(name, used);
    }
    for (const [name, spec] of this.specs.stubs) {
      const used = this.#used.get(name) ?? new Set<string>();
      for (const call of this.stubs.get(name)!.calls()) {
        const op = spec.operationOf(call.method, call.path);
        if (op) used.add(op.key);
      }
      if (used.size) this.#used.set(name, used);
    }
  }

  beforeScenario() {
    return this.#serial(() => this.#before());
  }

  /** `deadline`: when the test's own timeout is about to end, so `idle` reports before Vitest does. */
  afterScenario(deadline?: number) {
    return this.#serial(() => this.#after(deadline));
  }

  async #before() {
    this.#collectUsage();
    // A failed scenario skipped afterScenario(). One look, not a wait: it already failed, and a restart ends the work.
    for (const { proc, options } of this.#hooked("idle")) {
      if (this.#busy.has(proc) && (await probeIdle(proc, options.idle!))) this.#busy.delete(proc);
    }
    // Stop before the reset, start after. Not start-then-reset: the old process could still write into the
    // fresh database, and the new one would boot against stale rows.
    const restartService = (name: string, service: App) => service.exited || this.#busy.has(service) || this.opts.services[name]!.restart === "scenario";
    const services = [...this.services].filter(([name, service]) => restartService(name, service));
    const restartApp = !!this.app.exited || this.#busy.has(this.app) || this.opts.app.restart === "scenario";
    await this.#stop(restartApp, services);
    this.#busy.clear();
    this.#contract = [];
    await this.db.reset();
    for (const stub of this.stubs.values()) stub.reset();
    for (const recorder of this.recorders.values()) recorder.reset();
    this.mailbox?.reset();
    this.issuer?.reset();
    this.queryLog?.reset();
    this.interceptor?.passedThrough.clear();
    this.interceptor?.blocked.clear();
    this.interceptor?.failures.clear();
    await Promise.all([...this.containers.values()].map((c) => c.reset()));
    this.http.reset();
    await this.#startServices(services.filter(([name]) => !this.#afterApp(name)));
    if (restartApp) {
      this.app = await App.start(this.opts.app, this.opts.root, this.vars, "app", this.#appPort());
      Object.assign(this.vars, appVars(this.app));
      this.#http = this.#client();
      this.#reconnectGrpc();
    }
    await this.#startServices(services.filter(([name]) => this.#afterApp(name)));
    this.#grpc?.reset();
    for (const p of this.#processes()) p.beginScenario();
    // Not before the start: a cache filled at boot would hold the pre-reset rows.
    for (const { name, proc, options } of this.#hooked("reset")) {
      await callHook(proc, options.reset!, `${name}.reset`);
    }
    for (const { proc } of this.#hooked("idle")) this.#busy.add(proc);
    for (const ext of this.#extensions.values()) await ext.beforeScenario?.();
  }

  /** Last started first: the services that name the app, the app (if `app`), then the other services. */
  async #stop(app: boolean, services: [string, App][]) {
    const reversed = [...services].reverse();
    for (const [name, service] of reversed) if (this.#afterApp(name)) await service.stop();
    if (app) await this.app.stop();
    for (const [name, service] of reversed) if (!this.#afterApp(name)) await service.stop();
  }

  /** Start these services again on the ports they had, so the URLs handed to other processes stay valid. */
  async #startServices(services: [string, App][]) {
    const started: App[] = [];
    for (const [name, old] of services) {
      const service = await App.start(this.opts.services[name]!, this.opts.root, this.vars, `service.${name}`, old.port);
      this.services.set(name, service);
      started.push(service);
    }
    return started;
  }

  /** After the app restarted (on a new port, unless gRPC has its own): a new connection to it. */
  #reconnectGrpc() {
    if (!this.#grpc) return;
    this.#grpc.close();
    this.#grpc.address = this.#grpcAddress();
  }

  /** Failures that the scenario body can't see on its own. */
  async #after(deadline?: number) {
    await Promise.all(this.#processes().map((p) => p.settle()));
    this.#assertAlive();
    await this.#waitIdle(deadline);
    if (this.interceptor?.blocked.size) throw new Error(blockedHint([...this.interceptor.blocked]));
    const thrown = this.#checks.handlerErrors({ location: true });
    if (thrown.length > 0) throw new Error(`slicetest: a stub's reply threw, so the app got an error response instead of the reply:\n${thrown.join("\n")}`);
    const unmatched = this.#checks.unmatched();
    if (unmatched.length > 0) {
      throw new Error(`slicetest: the app called stubbed services with no matching route:\n${unmatched.join("\n")}`);
    }
    const contract = this.#contractViolations();
    if (contract.length > 0) {
      throw new Error(`slicetest: traffic doesn't match ${this.#checks.contractNames()}:\n${contract.map((c) => `  ${c}`).join("\n")}`);
    }
    const unused = this.#checks.unusedRoutes();
    if (this.opts.strictStubs && unused.length > 0) {
      throw new Error(
        `slicetest: stub routes the app never called (strictStubs):\n${unused.join("\n")}\n` +
          "Remove them, check that the scenario reaches the code that calls them, or mark them .optional() (YAML: optional: true).",
      );
    }
  }

  /** The app's responses against its spec, and the stubs' traffic against theirs. */
  #contractViolations() {
    return [...new Set([...this.#contract.map((c) => `app: ${c}`), ...this.#checks.stubContract()])];
  }

  /** The current scenario as a Mermaid sequence diagram. */
  async diagram() {
    const changes = this.opts.db.none ? undefined : await this.db.changesSinceStart().catch(() => undefined);
    return sequenceDiagram(this.http.requests, this.stubs.values(), changes, this.mailbox, this.#grpc?.calls, (s) => this.redactor.text(s));
  }

  /**
   * After a scenario: its diagram goes to the `SLICETEST_DIAGRAMS` directory (one Markdown page
   * per test file) and, when it failed on GitHub Actions, to the job summary.
   */
  async reportDiagram(file: string, scenario: string, failed: boolean, env = process.env) {
    const dir = env.SLICETEST_DIAGRAMS;
    const summary = failed && env.GITHUB_STEP_SUMMARY;
    if (!dir && !summary) return;
    let diagram: string;
    try {
      diagram = await this.diagram();
    } catch {
      return;
    }
    const rel = path.relative(this.opts.root, file).replace(/\\/g, "/");
    if (summary) await appendSummary(failureDiagram(rel, scenario, diagram), env);
    if (dir) {
      const out = path.resolve(this.opts.root, dir, `${rel.replace(/^(\.\.\/)+/, "")}.md`);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, diagramPage(out, rel, scenario, diagram, failed)).catch(() => {});
    }
  }

  beginReport(t0: number) {
    this.#report = process.env.SLICETEST_REPORT ? { t0, steps: [], active: false } : undefined;
  }

  async reportStep<T>(label: () => string, line: number | undefined, run: () => Promise<T>): Promise<T> {
    const report = this.#report;
    if (!report || report.active || report.steps.length >= 250) return run();
    report.active = true;
    const at = Math.max(0, Math.round(performance.now() - report.t0));
    const contract = this.#contract.length;
    const step: ReportStep = { title: clip(this.redactor.text(label()), 500), at, end: at, ...(line === undefined ? {} : { line }) };
    report.steps.push(step);
    const changes = this.opts.db.none ? undefined : await observeDbChanges(this.db).catch(() => undefined);
    try {
      return await run();
    } catch (error) {
      step.error = clip(this.redactor.text(error instanceof Error ? error.message : String(error)), 5_000);
      throw error;
    } finally {
      await changes?.().then((db) => { step.db = this.redactor.changes(db); }).catch(() => {});
      const problems = this.#contract.slice(contract, contract + 20);
      if (problems.length) step.contract = problems.map((problem) => clip(this.redactor.text(problem), 2_000));
      step.end = Math.round(performance.now() - report.t0);
      report.active = false;
    }
  }

  /**
   * After a scenario: its record goes to the `SLICETEST_REPORT` directory, for the HTML report. `t0` is
   * `performance.now()` when the scenario began; `error` is the failure's message.
   */
  async reportScenario(scenario: { file: string; name: string; id: string; tags?: readonly string[]; failed: boolean; startedAt: Date; t0: number; error?: string }, env = process.env) {
    const dir = env.SLICETEST_REPORT;
    if (!dir) return;
    try {
      const changes = this.opts.db.none ? {} : await this.db.changesSinceStart().catch(() => ({}));
      const sources = { history: this.http.requests, stubs: this.stubs.values(), grpc: this.#grpc?.calls };
      const logs = this.app.scenarioLogs();
      const record: ScenarioRecord = {
        file: path.relative(this.opts.root, scenario.file).replace(/\\/g, "/"),
        id: scenario.id,
        name: this.redactor.text(scenario.name),
        tags: scenario.tags?.map((tag) => this.redactor.text(tag)),
        status: scenario.failed ? "failed" : "passed",
        durationMs: Math.round(performance.now() - scenario.t0),
        startedAt: scenario.startedAt.toISOString(),
        events: buildEvents(sources, this.redactor, scenario.t0),
        activity: buildActivity(this.#processes(), this.mailbox, this.queryLog?.queries() ?? [], this.redactor, scenario.t0),
        steps: this.#report?.steps ?? [],
        db: this.redactor.changes(changes),
        mail: recordMail(this.mailbox, this.redactor),
        ...(scenario.failed ? { error: this.redactor.text(scenario.error ?? "the scenario failed"), diagnostics: clip(await this.diagnostics(), 60_000) } : {}),
        ...(logs ? { appOutput: clip(this.redactor.text(logs), 40_000) } : {}),
      };
      await writeRecord(path.resolve(this.opts.root, dir), record);
    } catch {
      // A report that can't be written must not fail the scenario it describes.
    }
  }

  /** What happened during the current scenario, printed when it fails. */
  async diagnostics() {
    const sections: string[] = [];
    // A request the app never answered: it may be on its way out (a Spring runner that failed after the port
    // opened). Wait for its exit, and show what it printed before the scenario, where the cause usually is.
    const unanswered = this.http.history.some((r) => !r.status);
    if (unanswered) await Promise.all(this.#processes().map((p) => p.settle()));
    for (const p of this.#processes()) {
      const exit = p.exited;
      if (exit) sections.push(`the ${p.label} exited (code ${exit.code}, signal ${exit.signal}); it will be restarted for the next scenario`);
    }
    const thrown = this.#checks.handlerErrors({ location: true });
    if (thrown.length > 0) sections.push(`stub replies that threw:\n${thrown.join("\n")}`);
    const unmatched = this.#checks.unmatched();
    if (unmatched.length > 0) sections.push(`stub calls with no matching route:\n${unmatched.join("\n")}`);
    const unused = this.#checks.unusedRoutes();
    if (unused.length > 0) sections.push(`stub routes the app never called:\n${unused.join("\n")}`);
    const chaos = [...this.stubs.values()].map((s) => s.describeChaos()).filter((c) => c !== undefined);
    if (chaos.length > 0) sections.push(chaos.join("\n"));
    const contract = this.#contractViolations();
    if (contract.length > 0) sections.push(`${this.#checks.contractLabel()}:\n${contract.map((c) => `  ${c}`).join("\n")}`);
    const history = this.http.history.map((r) => ({ ...r, url: this.redactor.url(r.url), text: this.redactor.body(r.text) }));
    if (history.length > 0) sections.push(`requests to the app:\n${formatHistory(history)}`);
    for (const ext of this.#extensions.values()) {
      const section = ext.diagnostics?.();
      if (section) sections.push(section);
    }
    if (this.#grpc?.calls.length) sections.push(`gRPC calls to the app:\n${this.#grpc.calls.map((c) => formatGrpcCall(this.redactor.value({ ...c }))).join("\n")}`);
    const stubCalls = [...this.stubs.values()].flatMap((s) => s.calls().map((c) => `  ${s.name}: ${formatStubCall({ ...c, body: this.redactor.body(c.body) })}`));
    if (stubCalls.length > 0) sections.push(`stub calls during this scenario:\n${collapseRepeats(stubCalls).join("\n")}`);
    if (!this.opts.db.none) try {
      const changes = formatChanges(this.redactor.changes(await this.db.changesSinceStart()));
      sections.push(changes ? `database changes during this scenario:\n${changes}` : "database changes during this scenario: (none)");
    } catch (e) {
      sections.push(`database changes during this scenario: unavailable (${(e as Error).message})`);
    }
    if (this.mailbox) sections.push(this.mailbox.describe());
    if (this.interceptor?.blocked.size) {
      sections.push(`calls refused by \`offline\` (no stub answers these hosts; add them to a stub's \`hosts\`):\n${summarizeHosts(this.interceptor.blocked).map((h) => `  ${h}`).join("\n")}`);
    }
    if (this.interceptor?.passedThrough.size) {
      sections.push(`outbound calls to hosts no stub intercepts (sent to the real host; add them to a stub's \`hosts\` to answer them):\n${this.#passedSummary().map((h) => `  ${h}`).join("\n")}`);
    }
    if (this.queryLog) {
      const q = this.queryLog.queries();
      const top = q.shapes().slice(0, 5).map((s) => `  ${s.count > 1 ? `×${s.count} ` : ""}${s.sql.length > 160 ? `${s.sql.slice(0, 157)}...` : s.sql}`);
      sections.push(q.length ? `SQL the app ran during this scenario (${q.length} statements, most frequent first):\n${top.join("\n")}` : "SQL the app ran during this scenario: (none)");
    }
    const logs = this.app.scenarioLogs();
    const earlier = unanswered ? linesBefore(this.app.logs(), logs, 40) : "";
    if (earlier) sections.push(`app output before this scenario (a request got no answer; the last lines it printed earlier):\n${earlier}`);
    sections.push(logs ? `app output during this scenario:\n${logs}` : "app output during this scenario: (none)");
    for (const [name, service] of this.services) {
      const out = service.scenarioLogs();
      sections.push(out ? `service ${name} output during this scenario:\n${out}` : `service ${name} output during this scenario: (none)`);
    }
    // Last, over everything: what the app printed, SQL, mail and the mismatches name values as text.
    return this.redactor.text(sections.join("\n\n"));
  }

  /** The hosts the app reached for real; those it couldn't reach keep their own line, with the reason. */
  #passedSummary() {
    const failed = this.interceptor!.failures;
    const passed = [...this.interceptor!.passedThrough];
    return [...summarizeHosts(passed.filter((h) => !failed.has(h))), ...passed.filter((h) => failed.has(h)).map((h) => this.#passedLine(h))];
  }

  /** A host the app reached for real, and why it couldn't be reached if it couldn't. */
  #passedLine(host: string) {
    const failure = this.interceptor?.failures.get(host);
    return failure ? `${host} (not reached: ${failure})` : host;
  }

  /** For `slicetest session`: a point to report from with `since()`. */
  mark(): RuntimeMark {
    return {
      calls: new Map([...this.stubs].map(([n, s]) => [n, s.calls().length])),
      grpc: this.#grpc?.calls.length ?? 0,
      errors: new Map([...this.stubs].map(([n, s]) => [n, s.handlerErrors().length])),
      contract: this.#contract.length,
      logs: new Map(this.#processes().map((p) => [p, p.mark()])),
      queries: this.queryLog?.mark(),
      mail: this.mailbox?.messages().length ?? 0,
      passed: new Set(this.interceptor?.passedThrough),
      blocked: new Set(this.interceptor?.blocked),
    };
  }

  /** What happened since `mark`: the parts of `diagnostics()`, for one session request. */
  since(mark: RuntimeMark): Omit<RequestReport, "request" | "response" | "error" | "notes" | "changes" | "busy"> {
    const stubCalls: RequestReport["stubCalls"] = [];
    const contract = this.#contract.slice(mark.contract).map((c) => `app: ${c}`);
    for (const [name, stub] of this.stubs) {
      const spec = this.specs.stubs.get(name);
      for (const c of stub.calls().slice(mark.calls.get(name) ?? 0)) {
        const sent = this.redactor.body(c.body);
        const body = sent ? (sent.length > 300 ? `${sent.slice(0, 300)}…` : sent) : undefined;
        if (c.grpc) {
          stubCalls.push({
            stub: name,
            method: "gRPC",
            path: c.grpc.method,
            matched: c.matched,
            ...(c.grpc.status ? { grpcStatus: c.grpc.status } : {}),
            ...(c.grpc.statusMessage ? { grpcMessage: c.grpc.statusMessage } : {}),
            ...(c.fallback ? { fallback: true } : {}),
            ...(c.fault ? { fault: c.fault } : {}),
            ...(!c.matched && stub.explain(c) ? { explain: stub.explain(c) } : {}),
            ...(body ? { body } : {}),
          });
          contract.push(...this.#checks.grpcProblems(name, c));
          continue;
        }
        stubCalls.push({
          stub: name,
          method: c.method,
          path: c.path,
          ...(c.query.size ? { query: String(c.query) } : {}),
          // An unmatched call is answered 501 without being recorded as a response.
          ...(c.response ? { status: c.response.status } : !c.matched ? { status: 501 } : {}),
          matched: c.matched,
          ...(c.fallback ? { fallback: true } : {}),
          ...(c.fault ? { fault: c.fault } : {}),
          ...(!c.matched && stub.explain(c) ? { explain: stub.explain(c) } : {}),
          ...(body ? { body } : {}),
        });
        if (spec) contract.push(...this.#checks.callProblems(name, spec, c));
      }
    }
    const queries = this.queryLog?.queries(mark.queries);
    const logsOf = (p: App) => (mark.logs.has(p) ? p.logs(mark.logs.get(p)) : p.logs());
    return {
      stubCalls,
      stubErrors: this.#checks.handlerErrors({ since: mark.errors }),
      contract: [...new Set(contract)],
      ...(this.#checks.contractLabel() !== "OpenAPI mismatches" ? { contractLabel: this.#checks.contractLabel() } : {}),
      ...(queries ? { sql: { count: queries.length, shapes: queries.shapes().slice(0, 10) } } : {}),
      mail: (this.mailbox?.messages() ?? []).slice(mark.mail).map((m) => ({ from: m.from, to: m.to, subject: m.subject })),
      unstubbedHosts: [...(this.interceptor?.passedThrough ?? [])].filter((h) => !mark.passed.has(h)).map((h) => this.#passedLine(h)),
      blockedHosts: [...(this.interceptor?.blocked ?? [])].filter((h) => !mark.blocked.has(h)),
      exits: this.#processes().flatMap((p) => (p.exited ? [`${p.label} exited (code ${p.exited.code}, signal ${p.exited.signal}); it is restarted before the next request`] : [])),
      output: { app: logsOf(this.app), services: Object.fromEntries([...this.services].map(([n, s]) => [n, logsOf(s)])) },
    };
  }

  /**
   * For `slicetest session`: wait until the processes have finished what the last request started.
   * Returns why they may not have (`idle` didn't answer in time), or undefined.
   */
  async settle(ms: number) {
    await Promise.all(this.#processes().map((p) => p.settle()));
    try {
      await this.#waitIdle(Date.now() + ms);
    } catch (e) {
      return (e as Error).message;
    }
    return undefined;
  }

  /**
   * For `slicetest session`: start the app and services again (`exited`: only those that exited), on the
   * ports they had, so the http client and URLs handed to other processes stay valid. Returns their labels.
   */
  restart(which: "all" | "exited") {
    return this.#serial(async () => {
      const services = [...this.services].filter(([, s]) => which === "all" || s.exited);
      const app = which === "all" || !!this.app.exited;
      await this.#stop(app, services);
      const restarted = await this.#startServices(services.filter(([name]) => !this.#afterApp(name)));
      if (app) {
        this.app = await App.start(this.opts.app, this.opts.root, this.vars, "app", this.app.port);
        restarted.push(this.app);
      }
      restarted.push(...(await this.#startServices(services.filter(([name]) => this.#afterApp(name)))));
      for (const p of restarted) p.beginScenario();
      return restarted.map((p) => p.label);
    });
  }

  /** Hand the coverage and recordings gathered so far to the run (merged when it ends). */
  async flush() {
    this.#collectUsage();
    if (this.#usageDir && this.#used.size > 0) {
      await writeShard(this.#usageDir, Object.fromEntries([...this.#used].map(([k, v]) => [k, [...v]])));
      this.#used.clear();
    }
    if (this.grpcCoverageDir && this.#grpcCovered.size > 0) {
      await writeShard(this.grpcCoverageDir, [...this.#grpcCovered]);
      this.#grpcCovered.clear();
    }
    if (this.coverageDir && this.#covered.size > 0) {
      await writeShard(this.coverageDir, [...this.#covered]);
      this.#covered.clear();
    }
    for (const [name, recorder] of this.recorders) {
      const added = recorder.added().splice(0);
      if (this.recordDir && added.length > 0) await writeShard(this.recordDir, added, `${name}.`);
    }
  }

  async stop() {
    await this.flush();
    await Promise.allSettled([...this.#extensions.values()].map((ext) => ext.stop?.()));
    this.#grpc?.close();
    for (const r of this.recorders.values()) r.close();
    const results = await Promise.allSettled([
      this.#stop(true, [...this.services]),
      this.db.close(),
      ...[...this.stubs.values()].map((s) => s.close()),
      ...[...this.containers.values()].map((c) => c.stop()),
      this.mailbox?.close(),
      this.issuer?.close(),
      this.queryLog?.close(),
      this.interceptor?.close(),
      this.neon?.close(),
    ]);
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  }

  #assertAlive() {
    for (const p of this.#processes()) {
      const exit = p.exited;
      if (exit) throw new Error(`slicetest: ${p.label} process exited (code ${exit.code}, signal ${exit.signal})\n${p.logs()}`);
    }
  }
}

function message(res: HttpResponse) {
  return { status: res.status, contentType: res.headers.get("content-type") ?? undefined, body: res.json ?? res.text, headers: Object.fromEntries(res.headers) };
}

/** One file per worker and flush in `dir`, which the run merges when it ends. */
async function writeShard(dir: string, data: unknown, prefix = "") {
  await writeFile(path.join(dir, `${prefix}${process.pid}-${randomUUID()}.json`), JSON.stringify(data)).catch(() => {});
}

/** `{{app.url}}` and `{{app.port}}`, for services started after the app and for `browser.url`. */
function appVars(app: App) {
  return { "app.url": app.url, "app.port": String(app.port) };
}

/** The last `n` lines of `all` (the app's recent output) that come before `scenario`, its last lines. */
function linesBefore(all: string, scenario: string, n: number) {
  const before = scenario ? all.slice(0, Math.max(0, all.length - scenario.length - 1)) : all;
  return before ? before.split("\n").slice(-n).join("\n") : "";
}
