import { App, interpolate, usesApp } from "../environment/app.js";
import type { Issuer } from "../stubs/auth.js";
import type { ResolvedOptions, ResolvedProcess } from "../config/config.js";
import type { Dependency } from "../environment/containers.js";
import { callHook, pollIdle, probeIdle } from "./hooks.js";
import { CoverageShards } from "./coverage-shards.js";
import { diagnostics } from "./diagnostics.js";
import { appVars, startEnvironment, type Environment, type SharedDirs } from "./environment.js";
import { diagramOf, reportDiagram, ScenarioReport, type FinishedScenario } from "./scenario-report.js";
import type { ScenarioView } from "./scenario-view.js";
import { markOf, since, type RuntimeMark } from "./session-snapshot.js";
import { StubChecks, type Specs } from "./stub-checks.js";
import { blockedHint } from "./startup.js";
import { ResetBlockedError, type Db } from "../database/db.js";
import { mutating, Probe } from "../mutation/probe.js";
import { HttpClient, probeRequests, type HttpResponse } from "../protocols/http.js";
import type { Interceptor } from "../network/intercept.js";
import type { Mailbox } from "../stubs/mail.js";
import type { NeonEndpoint } from "../database/neon.js";
import type { QueryLog } from "../database/query-log.js";
import { Redactor, setActiveRedactor } from "../reporting/redact.js";
import type { Recorder } from "../stubs/recording.js";
import { probeCalls, type Stub } from "../stubs/stub.js";
import { GrpcClient } from "../protocols/grpc-client.js";
import { buildTrace, mask, redactTrace, type MaskOptions, type Trace } from "../reporting/trace.js";

export type { RuntimeMark } from "./session-snapshot.js";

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

/** A part another entry point adds to the runtime (`slicetest/browser`'s browser), kept out of the Runtime's types. */
export interface RuntimeExtension {
  /** Before each scenario, after the reset and the restarts. */
  beforeScenario?(): void | Promise<void>;
  /** A section for a failed scenario's output, or nothing. */
  diagnostics?(): string | undefined;
  stop?(): Promise<void>;
}

/** Everything one test file needs: its own database, stub servers and app process. */
export class Runtime implements ScenarioView {
  #http: HttpClient;
  /** Responses from the app that don't match its OpenAPI spec, this scenario. */
  #contract: string[] = [];
  #grpc?: GrpcClient;
  readonly redactor: Redactor;
  #checks: StubChecks;
  #report: ScenarioReport;
  #extensions = new Map<symbol, RuntimeExtension>();

  /** Only with `--mutate`. */
  readonly probe?: Probe;

  app: App;
  readonly services: Map<string, App>;
  readonly db: Db;
  readonly stubs: Map<string, Stub>;
  readonly specs: Specs;
  private readonly recorders: Map<string, Recorder>;
  readonly containers: Map<string, Dependency>;
  readonly mailbox?: Mailbox;
  readonly issuer?: Issuer;
  readonly queryLog?: QueryLog;
  readonly interceptor?: Interceptor;
  readonly neon?: NeonEndpoint;
  private readonly opts: ResolvedOptions;
  private readonly vars: Record<string, string>;

  private constructor(env: Environment, readonly coverage: CoverageShards) {
    const { opts, specs, stubs, recorders } = env;
    ({ app: this.app, services: this.services, db: this.db, stubs: this.stubs, specs: this.specs, recorders: this.recorders, containers: this.containers } = env);
    ({ mailbox: this.mailbox, issuer: this.issuer, queryLog: this.queryLog, interceptor: this.interceptor, neon: this.neon, opts: this.opts, vars: this.vars } = env);
    this.redactor = Redactor.from(opts.redact);
    this.#checks = new StubChecks(stubs, specs, recorders);
    this.#report = new ScenarioReport(this, opts.root);
    setActiveRedactor(this.redactor);
    if (mutating()) {
      const probe = (this.probe = new Probe(this));
      for (const stub of stubs.values()) probeCalls(stub, (call) => probe.call(stub.name, call));
    }
    this.#http = this.#client();
    if (specs.grpcApp) {
      this.#grpc = new GrpcClient(this.#grpcAddress(), specs.grpcApp);
      if (process.env.SLICETEST_REPORT) {
        const call = this.#grpc.call.bind(this.#grpc);
        this.#grpc.call = (method, ...args) => this.reportStep(() => `gRPC ${method}`, undefined, () => call(method, ...args));
      }
      this.#grpc.onResponse((res) => {
        if (!this.probe?.rerunning) this.coverage.grpcCovered.add(`${res.method} ${res.status}`);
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
    const { probe } = this;
    if (probe) probeRequests(http, (method, path) => probe.request(method, path));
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
          if (key && !this.probe?.rerunning) this.coverage.covered.add(key);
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

  get checks() {
    return this.#checks;
  }

  get grpc() {
    return this.#grpc;
  }

  get contract(): readonly string[] {
    return this.#contract;
  }

  get hasDatabase() {
    return !this.opts.db.none;
  }

  extensionDiagnostics() {
    return [...this.#extensions.values()].flatMap((ext) => ext.diagnostics?.() || []);
  }

  /** The resolved config this runtime was started with. */
  get options() {
    return this.opts;
  }

  static async start(opts: ResolvedOptions, shared: SharedDirs) {
    const env = await startEnvironment(opts, shared);
    try {
      const coverage = new CoverageShards({ coverage: shared.coverageDir, usage: shared.usageDir, grpcCoverage: shared.grpcCoverageDir, record: shared.recordDir });
      const runtime = new Runtime(env, coverage);
      if (env.notice) runtime.notices.push(env.notice);
      return runtime;
    } catch (e) {
      await env.teardown(e);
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
  get processes() {
    return [this.app, ...this.services.values()];
  }

  // Marked busy until afterScenario() sees `idle` answer 2xx, so a scenario that failed, or that Vitest
  // timed out mid-wait, leaves its processes flagged and the next scenario restarts them.
  #busy = new Set<App>();
  #queue: Promise<unknown> = Promise.resolve();
  /** A reset found a lock held: starting every process again ends the transaction that holds it. */
  #blocked = false;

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

  /** Said while starting; `session start` repeats it, as its app's output goes to a log. */
  readonly notices: string[] = [];

  /** Note which provider operations the stubs were called for, before their calls are cleared. */
  #collectUsage() {
    this.coverage.collectUsage(this.stubs, this.specs.stubs);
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
    const restartService = (name: string, service: App) => this.#blocked || service.exited || this.#busy.has(service) || this.opts.services[name]!.restart === "scenario";
    const services = [...this.services].filter(([name, service]) => restartService(name, service));
    const restartApp = this.#blocked || !!this.app.exited || this.#busy.has(this.app) || this.opts.app.restart === "scenario";
    await this.#stop(restartApp, services);
    this.#busy.clear();
    this.#blocked = false;
    this.#contract = [];
    try {
      await this.db.reset();
    } catch (e) {
      if (e instanceof ResetBlockedError) {
        this.#blocked = true;
        e.message += "\nThe app and its services are restarted before the next scenario.";
        // Or the previous scenario's calls would be printed as this one's.
        this.#forget();
      }
      throw e;
    }
    this.#forget();
    await Promise.all([...this.containers.values()].map((c) => c.reset()));
    await this.#startServices(services.filter(([name]) => !this.#afterApp(name)));
    if (restartApp) {
      this.app = await App.start(this.opts.app, this.opts.root, this.vars, "app", this.#appPort());
      Object.assign(this.vars, appVars(this.app));
      this.#http = this.#client();
      this.#reconnectGrpc();
    }
    await this.#startServices(services.filter(([name]) => this.#afterApp(name)));
    this.#grpc?.reset();
    for (const p of this.processes) p.beginScenario();
    // Not before the start: a cache filled at boot would hold the pre-reset rows.
    for (const { name, proc, options } of this.#hooked("reset")) {
      await callHook(proc, options.reset!, `${name}.reset`);
    }
    for (const { proc } of this.#hooked("idle")) this.#busy.add(proc);
    for (const ext of this.#extensions.values()) await ext.beforeScenario?.();
  }

  /** What the previous scenario left in slicetest's own memory: stubs, mail, requests and the rest. */
  #forget() {
    for (const stub of this.stubs.values()) stub.reset();
    for (const recorder of this.recorders.values()) recorder.reset();
    this.mailbox?.reset();
    this.issuer?.reset();
    this.queryLog?.reset();
    this.interceptor?.passedThrough.clear();
    this.interceptor?.blocked.clear();
    this.interceptor?.failures.clear();
    this.http.reset();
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
    await Promise.all(this.processes.map((p) => p.settle()));
    this.#assertAlive();
    await this.#waitIdle(deadline);
    if (this.interceptor?.blocked.size) throw new Error(blockedHint([...this.interceptor.blocked]));
    const thrown = this.#checks.handlerErrors({ location: true });
    if (thrown.length > 0) throw new Error(`slicetest: a stub's reply threw, so the app got an error response instead of the reply:\n${thrown.join("\n")}`);
    const unmatched = this.#checks.unmatched();
    if (unmatched.length > 0) {
      throw new Error(`slicetest: the app called stubbed services with no matching route:\n${unmatched.join("\n")}`);
    }
    const contract = this.contractViolations();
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
  contractViolations() {
    return [...new Set([...this.#contract.map((c) => `app: ${c}`), ...this.#checks.stubContract()])];
  }

  /** The current scenario as a Mermaid sequence diagram. */
  diagram() {
    return diagramOf(this);
  }

  /** After a scenario: its diagram goes to the `SLICETEST_DIAGRAMS` directory and, when it failed on GitHub Actions, to the job summary. */
  reportDiagram(file: string, scenario: string, failed: boolean, env = process.env) {
    return reportDiagram(this, this.opts.root, file, scenario, failed, env);
  }

  beginReport(t0: number) {
    this.#report.begin(t0);
  }

  reportStep<T>(label: () => string, line: number | undefined, run: () => Promise<T>): Promise<T> {
    return this.probe?.rerunning ? run() : this.#report.step(label, line, run);
  }

  /** After a scenario: its record goes to the `SLICETEST_REPORT` directory, for the HTML report. */
  reportScenario(scenario: FinishedScenario, env = process.env) {
    return this.#report.scenario(scenario, env);
  }

  /** What happened during the current scenario, printed when it fails. */
  diagnostics() {
    return diagnostics(this);
  }

  /** For `slicetest session`: a point to report from with `since()`. */
  mark(): RuntimeMark {
    return markOf(this);
  }

  /** What happened since `mark`: the parts of `diagnostics()`, for one session request. */
  since(mark: RuntimeMark) {
    return since(this, mark);
  }

  /**
   * For `slicetest session`: wait until the processes have finished what the last request started.
   * Returns why they may not have (`idle` didn't answer in time), or undefined.
   */
  async settle(ms: number) {
    await Promise.all(this.processes.map((p) => p.settle()));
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
    await this.coverage.flush(this.recorders);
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
    for (const p of this.processes) {
      const exit = p.exited;
      if (exit) throw new Error(`slicetest: ${p.label} process exited (code ${exit.code}, signal ${exit.signal})\n${p.logs()}`);
    }
  }
}

function message(res: HttpResponse) {
  return { status: res.status, contentType: res.headers.get("content-type") ?? undefined, body: res.json ?? res.text, headers: Object.fromEntries(res.headers) };
}
