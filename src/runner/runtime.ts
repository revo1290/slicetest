import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { App, freePort } from "../environment/app.js";
import { Issuer } from "../stubs/auth.js";
import { seedFiles, type HookOptions, type ResolvedOptions, type ResolvedProcess } from "../config/config.js";
import { Dependency } from "../environment/containers.js";
import { connectionVars } from "../database/connection.js";
import { Db, formatChanges, noDatabase } from "../database/db.js";
import { diagramPage, failureDiagram, sequenceDiagram } from "../reporting/diagram.js";
import { appendSummary } from "../reporting/ci.js";
import { engineFor, type Engine } from "../database/drivers/index.js";
import { formatHistory, HttpClient, type HttpResponse } from "../protocols/http.js";
import { Interceptor } from "../network/intercept.js";
import { machineNetwork, needsNetwork } from "../network/network.js";
import { Mailbox } from "../stubs/mail.js";
import { NEON_DOMAIN, NeonEndpoint, neonUrl } from "../database/neon.js";
import { appSpecFile, OpenApiSpec } from "../protocols/openapi.js";
import { QueryLog } from "../database/query-log.js";
import { Redactor, setActiveRedactor } from "../reporting/redact.js";
import { Recorder } from "../stubs/recording.js";
import type { RequestReport } from "../reporting/session-report.js";
import { Stub, type RecordedCall } from "../stubs/stub.js";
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

  private constructor(
    public app: App,
    readonly services: Map<string, App>,
    readonly db: Db,
    readonly stubs: Map<string, Stub>,
    private readonly opts: ResolvedOptions,
    private readonly vars: Record<string, string>,
    private readonly specs: { app?: OpenApiSpec; stubs: Map<string, OpenApiSpec>; grpcApp?: ProtoSchema },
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
    setActiveRedactor(this.redactor);
    this.#http = this.#client();
    if (specs.grpcApp) {
      this.#grpc = new GrpcClient(this.#grpcAddress(), specs.grpcApp);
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

  static async start(opts: ResolvedOptions, shared: { adminUrl: string; template: string; prefix: string; coverageDir?: string; recordDir?: string; usageDir?: string; grpcCoverageDir?: string }) {
    const engine = opts.db.none ? undefined : await engineFor(opts);
    const url = engine ? await ensureWorkerDatabase(engine, shared.adminUrl, shared.template, shared.prefix) : "";
    const stubs = new Map<string, Stub>();
    const recorders = new Map<string, Recorder>();
    const containers = new Map<string, Dependency>();
    const services = new Map<string, App>();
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
      // A registered route wins, then a recording of the real service, then an answer made up from its spec.
      for (const [name, stub] of stubs) {
        const recorder = recorders.get(name);
        if (stub.proto) {
          const auto = opts.openapi.autoReply.includes(name);
          if (!recorder && !auto) continue;
          const proto = stub.proto;
          // autoReply on a gRPC stub: the method's output with every field at its default.
          stub.grpcFallback(async (call, method) => (await recorder?.answerGrpc(call, method, proto)) ?? (auto ? (method.serverStreaming ? { stream: [] } : { message: {} }) : undefined), recorder?.hint());
          continue;
        }
        const spec = opts.openapi.autoReply.includes(name) ? specs.stubs.get(name) : undefined;
        if (!recorder && !spec) continue;
        stub.fallback(async (call) => (await recorder?.answer(call)) ?? spec?.exampleResponse(call.method, call.path), recorder?.hint());
      }
      db = engine
        ? await Db.connect(await engine.driver(url), url, {
            schemas: opts.db.schemas,
            keep: opts.db.keep,
            ignoreChanges: opts.db.ignoreChanges,
            seedFiles: seedFiles(opts.db.seed).map((f) => path.resolve(opts.root, f)),
          })
        : noDatabase();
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
      for (const [name, service] of Object.entries(opts.services)) {
        const started = await App.start(service, opts.root, vars, `service.${name}`);
        services.set(name, started);
        vars[`service.${name}`] = started.url;
        vars[`service.${name}.port`] = String(started.port);
      }
      const app = await App.start(opts.app, opts.root, vars);
      if (opts.openapi.fromApp) specs.app = await fetchAppSpec(app.url, opts.openapi.fromApp, shared.coverageDir);
      const runtime = new Runtime(app, services, db, stubs, opts, vars, specs, shared.coverageDir, recorders, shared.recordDir, containers, mailbox, issuer, queryLog, interceptor, neon);
      runtime.#usageDir = shared.usageDir;
      runtime.grpcCoverageDir = shared.grpcCoverageDir;
      return runtime;
    } catch (e) {
      await Promise.all([...services.values()].map((s) => s.stop()));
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
    if (restartApp) await this.app.stop();
    for (const [, service] of [...services].reverse()) await service.stop();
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
    for (const [name, old] of services) {
      this.services.set(name, await App.start(this.opts.services[name]!, this.opts.root, this.vars, `service.${name}`, old.port));
    }
    if (restartApp) {
      this.app = await App.start(this.opts.app, this.opts.root, this.vars);
      this.#http = this.#client();
      this.#reconnectGrpc();
    }
    this.#grpc?.reset();
    for (const p of this.#processes()) p.beginScenario();
    // Not before the start: a cache filled at boot would hold the pre-reset rows.
    for (const { name, proc, options } of this.#hooked("reset")) {
      await callHook(proc, options.reset!, `${name}.reset`);
    }
    for (const { proc } of this.#hooked("idle")) this.#busy.add(proc);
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
    const thrown = this.#handlerErrors();
    if (thrown.length > 0) throw new Error(`slicetest: a stub's reply threw, so the app got an error response instead of the reply:\n${thrown.join("\n")}`);
    const unmatched = this.#unmatched();
    if (unmatched.length > 0) {
      throw new Error(`slicetest: the app called stubbed services with no matching route:\n${unmatched.join("\n")}`);
    }
    const contract = this.#contractViolations();
    if (contract.length > 0) {
      throw new Error(`slicetest: traffic doesn't match ${this.#contractNames()}:\n${contract.map((c) => `  ${c}`).join("\n")}`);
    }
    const unused = this.#unusedRoutes();
    if (this.opts.strictStubs && unused.length > 0) {
      throw new Error(
        `slicetest: stub routes the app never called (strictStubs):\n${unused.join("\n")}\n` +
          "Remove them, check that the scenario reaches the code that calls them, or mark them .optional() (YAML: optional: true).",
      );
    }
  }

  #unusedRoutes() {
    return [...this.stubs.values()].flatMap((s) => s.unusedRoutes().map((r) => `  ${s.name}: ${r}`));
  }

  #contractLabel() {
    const names = this.#contractNames();
    return names === "the OpenAPI spec" ? "OpenAPI mismatches" : names === "the .proto files" ? ".proto mismatches" : "OpenAPI / .proto mismatches";
  }

  /** "the OpenAPI spec", "the .proto files", or both: what the scenario's traffic is checked against. */
  #contractNames() {
    const openapi = !!this.specs.app || this.specs.stubs.size > 0;
    const proto = !!this.specs.grpcApp || [...this.stubs.values()].some((s) => s.proto);
    return openapi && proto ? "the OpenAPI spec / .proto files" : proto ? "the .proto files" : "the OpenAPI spec";
  }

  /** Where a gRPC stub call, or the stub's reply, doesn't match the stub's .proto. */
  #grpcStubProblems(name: string, call: RecordedCall) {
    const g = call.grpc;
    if (!g) return [];
    // An unknown method is already reported as an unmatched call, with the closest one.
    const request = this.stubs.get(name)!.proto!.method(g.method) ? g.problems.map((p) => `app → ${name}: ${g.method}: ${p}`) : [];
    return [...request, ...g.replyProblems.map((p) => `stub ${name} reply to ${g.method} (the real service couldn't answer this way): ${p}`)];
  }

  /** The app's responses against its spec, and its calls to stubs (and the stubs' replies) against theirs. */
  #contractViolations() {
    const out = this.#contract.map((c) => `app: ${c}`);
    for (const [name, stub] of this.stubs) if (stub.proto) for (const call of stub.calls()) out.push(...this.#grpcStubProblems(name, call));
    for (const [name, spec] of this.specs.stubs) {
      for (const call of this.stubs.get(name)!.calls()) {
        try {
          out.push(...this.#checkStubCall(name, spec, call));
        } catch (e) {
          out.push(`app → ${name}: ${call.method} ${call.path}: couldn't check against ${spec.file}: ${(e as Error).message}`);
        }
      }
    }
    return [...new Set(out)];
  }

  #checkStubCall(name: string, spec: OpenApiSpec, call: RecordedCall) {
    if (!call.matched) return []; // already reported as an unmatched call
    const req = { contentType: header(call.headers["content-type"]), body: call.json ?? call.body, query: call.query, headers: call.headers };
    const out = spec.checkRequest(call.method, call.path, req).map((c) => `app → ${name}: ${c}`);
    const res = call.response;
    if (res) {
      const body = res.body ? (parseJson(res.body) ?? res.body) : "";
      const problems = spec.checkResponse(call.method, call.path, { status: res.status, contentType: res.headers["content-type"], body, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v])) });
      out.push(...problems.map((c) => `stub ${name} reply (the real service wouldn't answer this way): ${c}`));
    }
    return out;
  }

  #handlerErrors() {
    return [...this.stubs.values()].flatMap((s) =>
      s.handlerErrors().map(({ call, error }) => {
        const where = (error as Error)?.stack?.split("\n").find((l) => /^\s+at /.test(l) && !l.includes("node_modules") && !l.includes("node:"))?.trim();
        return `  ${s.name}: ${describeStubCall(call)}: ${error instanceof Error ? error.message : String(error)}${where ? `\n    ${where}` : ""}`;
      }),
    );
  }

  #unmatched() {
    return [...this.stubs.values()].flatMap((s) => {
      const calls = s.unmatched();
      if (calls.length === 0) return [];
      const routes = s.describeRoutes();
      return [
        ...calls.flatMap((c) => {
          const why = s.explain(c);
          return [`  ${s.name}: ${describeStubCall(c)}`, ...(why ? [`    ${why}`] : [])];
        }),
        `    registered on ${s.name}: ${routes.length ? routes.join(", ") : "(none)"}`,
        ...(this.recorders.has(s.name) ? [`    ${this.recorders.get(s.name)!.hint()}`] : []),
      ];
    });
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

  /** What happened during the current scenario, printed when it fails. */
  async diagnostics() {
    const sections: string[] = [];
    for (const p of this.#processes()) {
      const exit = p.exited;
      if (exit) sections.push(`the ${p.label} exited (code ${exit.code}, signal ${exit.signal}); it will be restarted for the next scenario`);
    }
    const thrown = this.#handlerErrors();
    if (thrown.length > 0) sections.push(`stub replies that threw:\n${thrown.join("\n")}`);
    const unmatched = this.#unmatched();
    if (unmatched.length > 0) sections.push(`stub calls with no matching route:\n${unmatched.join("\n")}`);
    const unused = this.#unusedRoutes();
    if (unused.length > 0) sections.push(`stub routes the app never called:\n${unused.join("\n")}`);
    const chaos = [...this.stubs.values()].map((s) => s.describeChaos()).filter((c) => c !== undefined);
    if (chaos.length > 0) sections.push(chaos.join("\n"));
    const contract = this.#contractViolations();
    if (contract.length > 0) sections.push(`${this.#contractLabel()}:\n${contract.map((c) => `  ${c}`).join("\n")}`);
    const history = this.http.history.map((r) => ({ ...r, url: this.redactor.url(r.url), text: this.redactor.body(r.text) }));
    if (history.length > 0) sections.push(`requests to the app:\n${formatHistory(history)}`);
    if (this.#grpc?.calls.length) sections.push(`gRPC calls to the app:\n${this.#grpc.calls.map((c) => formatGrpcCall(this.redactor.value({ ...c }))).join("\n")}`);
    const stubCalls = [...this.stubs.values()].flatMap((s) => s.calls().map((c) => `  ${s.name}: ${formatStubCall({ ...c, body: this.redactor.body(c.body) })}`));
    if (stubCalls.length > 0) sections.push(`stub calls during this scenario:\n${stubCalls.join("\n")}`);
    if (!this.opts.db.none) try {
      const changes = formatChanges(this.redactor.changes(await this.db.changesSinceStart()));
      sections.push(changes ? `database changes during this scenario:\n${changes}` : "database changes during this scenario: (none)");
    } catch (e) {
      sections.push(`database changes during this scenario: unavailable (${(e as Error).message})`);
    }
    if (this.mailbox) sections.push(this.mailbox.describe());
    if (this.interceptor?.passedThrough.size) {
      sections.push(`outbound calls to hosts no stub intercepts (sent to the real host; add them to a stub's \`hosts\` to answer them):\n${[...this.interceptor.passedThrough].map((h) => `  ${this.#passedLine(h)}`).join("\n")}`);
    }
    if (this.queryLog) {
      const q = this.queryLog.queries();
      const top = q.shapes().slice(0, 5).map((s) => `  ${s.count > 1 ? `×${s.count} ` : ""}${s.sql.length > 160 ? `${s.sql.slice(0, 157)}...` : s.sql}`);
      sections.push(q.length ? `SQL the app ran during this scenario (${q.length} statements, most frequent first):\n${top.join("\n")}` : "SQL the app ran during this scenario: (none)");
    }
    const logs = this.app.scenarioLogs();
    sections.push(logs ? `app output during this scenario:\n${logs}` : "app output during this scenario: (none)");
    for (const [name, service] of this.services) {
      const out = service.scenarioLogs();
      sections.push(out ? `service ${name} output during this scenario:\n${out}` : `service ${name} output during this scenario: (none)`);
    }
    // Last, over everything: what the app printed, SQL, mail and the mismatches name values as text.
    return this.redactor.text(sections.join("\n\n"));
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
    const stubErrors: string[] = [];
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
          contract.push(...this.#grpcStubProblems(name, c));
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
        if (spec) {
          try {
            contract.push(...this.#checkStubCall(name, spec, c));
          } catch (e) {
            contract.push(`app → ${name}: ${c.method} ${c.path}: couldn't check against ${spec.file}: ${(e as Error).message}`);
          }
        }
      }
      for (const { call, error } of stub.handlerErrors().slice(mark.errors.get(name) ?? 0)) {
        stubErrors.push(`  ${name}: ${describeStubCall(call)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const queries = this.queryLog?.queries(mark.queries);
    const logsOf = (p: App) => (mark.logs.has(p) ? p.logs(mark.logs.get(p)) : p.logs());
    return {
      stubCalls,
      stubErrors,
      contract: [...new Set(contract)],
      ...(this.#contractLabel() !== "OpenAPI mismatches" ? { contractLabel: this.#contractLabel() } : {}),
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
      if (app) await this.app.stop();
      for (const [, service] of [...services].reverse()) await service.stop();
      const restarted: App[] = [];
      for (const [name, old] of services) {
        const started = await App.start(this.opts.services[name]!, this.opts.root, this.vars, `service.${name}`, old.port);
        this.services.set(name, started);
        restarted.push(started);
      }
      if (app) {
        this.app = await App.start(this.opts.app, this.opts.root, this.vars, "app", this.app.port);
        restarted.push(this.app);
      }
      for (const p of restarted) p.beginScenario();
      return restarted.map((p) => p.label);
    });
  }

  /** Hand the coverage and recordings gathered so far to the run (merged when it ends). */
  async flush() {
    this.#collectUsage();
    if (this.#usageDir && this.#used.size > 0) {
      const data = Object.fromEntries([...this.#used].map(([k, v]) => [k, [...v]]));
      await writeFile(path.join(this.#usageDir, `${process.pid}-${randomUUID()}.json`), JSON.stringify(data)).catch(() => {});
      this.#used.clear();
    }
    if (this.grpcCoverageDir && this.#grpcCovered.size > 0) {
      await writeFile(path.join(this.grpcCoverageDir, `${process.pid}-${randomUUID()}.json`), JSON.stringify([...this.#grpcCovered])).catch(() => {});
      this.#grpcCovered.clear();
    }
    if (this.coverageDir && this.#covered.size > 0) {
      await writeFile(path.join(this.coverageDir, `${process.pid}-${randomUUID()}.json`), JSON.stringify([...this.#covered])).catch(() => {});
      this.#covered.clear();
    }
    for (const [name, recorder] of this.recorders) {
      const added = recorder.added().splice(0);
      if (this.recordDir && added.length > 0) {
        await writeFile(path.join(this.recordDir, `${name}.${process.pid}-${randomUUID()}.json`), JSON.stringify(added)).catch(() => {});
      }
    }
  }

  async stop() {
    await this.flush();
    this.#grpc?.close();
    for (const r of this.recorders.values()) r.close();
    const results = await Promise.allSettled([
      this.app.stop(),
      ...[...this.services.values()].map((s) => s.stop()),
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

/** One database per vitest worker, cloned from the migrated template and reused across its test files. */
async function ensureWorkerDatabase(engine: Engine, adminUrl: string, template: string, prefix: string) {
  const name = `${prefix}_w${process.env.VITEST_POOL_ID ?? process.pid}`;
  const admin = await engine.admin(adminUrl);
  try {
    if (!(await admin.databases(name)).includes(name)) await admin.clone(template, name);
    return admin.urlFor(name);
  } finally {
    await admin.close();
  }
}

const HOOK_TIMEOUT = 5000;

/** Not `new URL(path, base)` alone: `//host/x` and `/\host` would send the request to another host. */
function hookUrl(proc: App, hook: HookOptions) {
  const url = new URL(hook.path, proc.url);
  if (url.origin !== new URL(proc.url).origin) throw new Error(`slicetest: hook path ${JSON.stringify(hook.path)} leaves the ${proc.label} (${url.origin}); use a path on the app`);
  return url;
}

async function callHook(proc: App, hook: HookOptions, where: string) {
  const method = (hook.method ?? "POST").toUpperCase();
  const what = `${method} ${hook.path}`;
  let res: Response;
  try {
    // Not following redirects: a 3xx must not move the request off the app.
    res = await fetch(hookUrl(proc, hook), { method, redirect: "manual", signal: AbortSignal.timeout(hook.timeout ?? HOOK_TIMEOUT) });
  } catch (e) {
    throw new Error(`slicetest: ${where}: ${what} failed: ${(e as Error).message}. The ${proc.label}'s in-process state wasn't reset, so this scenario could see the previous one's. Check that the ${proc.label} serves ${hook.path}.`);
  }
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status >= 300) {
    throw new Error(`slicetest: ${where}: ${what} answered ${res.status}${body ? `: ${body}` : ""}. The ${proc.label}'s in-process state wasn't reset, so this scenario could see the previous one's.`);
  }
}

/** One request: is the process idle right now. */
async function probeIdle(proc: App, hook: HookOptions) {
  try {
    const res = await fetch(hookUrl(proc, hook), { method: (hook.method ?? "GET").toUpperCase(), redirect: "manual", signal: AbortSignal.timeout(1000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/** Poll `app.idle` until it answers 2xx, for `timeout` or until `deadline` (epoch ms), whichever is first. */
async function pollIdle(proc: App, hook: HookOptions, where: string, deadline?: number) {
  const timeout = hook.timeout ?? HOOK_TIMEOUT;
  const start = Date.now();
  const limit = Math.min(start + timeout, deadline ?? Infinity);
  const method = (hook.method ?? "GET").toUpperCase();
  let last = "no answer";
  for (;;) {
    try {
      const res = await fetch(hookUrl(proc, hook), { method, redirect: "manual", signal: AbortSignal.timeout(Math.max(100, Math.min(1000, limit - Date.now()))) });
      const body = (await res.text().catch(() => "")).trim().slice(0, 200);
      if (res.ok) return;
      last = `${res.status}${body ? ` ${body}` : ""}`;
    } catch (e) {
      last = (e as Error).message;
    }
    if (Date.now() >= limit) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const cut = limit < start + timeout ? `; the test's own timeout left no more (raise it, or lower ${where}.timeout)` : "";
  throw new Error(
    `slicetest: ${where}: the ${proc.label} still had background work after ${Date.now() - start}ms (${method} ${hook.path} last answered: ${last})${cut}. ` +
      `Left running, it would write into a later scenario, so the ${proc.label} is restarted before the next one. Finish the work before the scenario ends, wait for it in the scenario, or raise the timeout.`,
  );
}

/** One gRPC call to the app, for the failure output. */
function formatGrpcCall(r: import("../protocols/grpc-client.js").GrpcResponse) {
  const reply = r.messages.length ? JSON.stringify(r.messages.length > 1 ? r.messages : r.message) : "";
  const shown = reply.length > 120 ? `${reply.slice(0, 120)}…` : reply;
  return `  ${r.method} → ${r.status}${r.statusMessage ? ` ${JSON.stringify(r.statusMessage)}` : ""} (${r.durationMs}ms)${shown ? `  ${shown}` : ""}`;
}

/** One stub call and its answer, for the failure output. */
function formatStubCall(c: RecordedCall) {
  const body = c.body ? `  ${c.body.length > 120 ? `${c.body.slice(0, 120)}…` : c.body.replace(/\s+/g, " ")}` : "";
  const g = c.grpc;
  const answer = c.fault === "reset" ? "connection dropped" : g ? (g.status ?? "no answer") + (g.statusMessage ? ` ${JSON.stringify(g.statusMessage)}` : "") : c.response ? String(c.response.status) : c.matched ? "no answer" : "501";
  const why = !c.matched ? " (no route matched)" : c.fallback ? " (fallback)" : c.fault ? " (chaos)" : "";
  return `${describeStubCall(c)} → ${answer}${why}${body}`;
}

/** `POST /v1/charges?x=1`, or the method for a gRPC call. */
function describeStubCall(c: RecordedCall) {
  return c.grpc ? c.grpc.method : `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`;
}

function message(res: HttpResponse) {
  return { status: res.status, contentType: res.headers.get("content-type") ?? undefined, body: res.json ?? res.text, headers: Object.fromEntries(res.headers) };
}

function header(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The app's own spec, served at `route` (springdoc's /v3/api-docs, FastAPI's /openapi.json, …). */
async function fetchAppSpec(appUrl: string, route: string, coverageDir?: string) {
  let text: string;
  try {
    const res = await fetch(new URL(route, appUrl));
    if (!res.ok) throw new Error(`it answered ${res.status}`);
    text = await res.text();
  } catch (e) {
    throw new Error(`slicetest: openapi.fromApp: couldn't get the spec from GET ${route}: ${(e as Error).message}`);
  }
  const spec = OpenApiSpec.parse(text, `GET ${route}`);
  if (coverageDir) {
    const file = appSpecFile(coverageDir);
    const pending = `${file}.${randomUUID()}`;
    // Other workers can fetch the spec while this one publishes it for the coverage report.
    try {
      await writeFile(pending, text);
      await rename(pending, file);
    } finally {
      await rm(pending, { force: true }).catch(() => {});
    }
  }
  return spec;
}

/** Hosts package managers download from: a build tool fetching dependencies while it starts the app. */
const REGISTRIES = /(^|\.)(maven\.apache\.org|repo1\.maven\.org|plugins\.gradle\.org|services\.gradle\.org|registry\.npmjs\.org|registry\.yarnpkg\.com|proxy\.golang\.org|sum\.golang\.org|pypi\.org|files\.pythonhosted\.org|crates\.io|rubygems\.org)$/;

export function blockedHint(hosts: string[]) {
  const message = `slicetest: offline: the app tried to reach ${hosts.join(", ")}, which no stub answers. Add ${hosts.length > 1 ? "them" : "it"} to a stub's \`hosts\` (or remove \`offline\`).`;
  const registries = hosts.filter((h) => REGISTRIES.test(h));
  if (registries.length === 0) return message;
  return `${message}\n${registries.join(", ")} ${registries.length > 1 ? "are package registries" : "is a package registry"}: the command that starts the app (gradle bootRun, mvn spring-boot:run, go run, …) is downloading dependencies, through slicetest's proxy. Download them in \`app.build\` (./gradlew bootJar, mvn package), or start a built artifact (java -jar).`;
}
