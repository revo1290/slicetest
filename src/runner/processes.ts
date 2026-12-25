import { App, usesApp } from "../environment/app.js";
import type { ResolvedOptions, ResolvedProcess } from "../config/config.js";
import { appVars } from "./environment.js";
import { callHook, pollIdle, probeIdle } from "./hooks.js";

/** What `stopForScenario()` stopped, for `startForScenario()` to start again after the reset. */
export interface Stopped {
  app: boolean;
  services: [string, App][];
}

/** The app and the `services`: their restarts, their `reset` and `idle` hooks, and stopping them. */
export class Processes {
  // Marked busy until waitIdle() sees `idle` answer 2xx, so a scenario that failed, or that Vitest
  // timed out mid-wait, leaves its processes flagged and the next scenario restarts them.
  #busy = new Set<App>();

  constructor(
    public app: App,
    readonly services: Map<string, App>,
    private readonly opts: ResolvedOptions,
    private readonly vars: Record<string, string>,
  ) {}

  /** The app and every service. */
  get all() {
    return [this.app, ...this.services.values()];
  }

  /** Services that name the app start after it, and keep the app on its port when it restarts. */
  #afterApp(name: string) {
    return usesApp(this.opts.services[name]!);
  }

  /** The port a restarted app gets: its old one when a service was handed {{app.url}}, else a fresh one. */
  #appPort() {
    return Object.keys(this.opts.services).some((n) => this.#afterApp(n)) ? this.app.port : undefined;
  }

  #hooked(hook: "reset" | "idle") {
    const all = [
      { name: "app", proc: this.app, options: this.opts.app as ResolvedProcess },
      ...[...this.services].map(([n, proc]) => ({ name: `services.${n}`, proc, options: this.opts.services[n]! })),
    ];
    return all.filter((p) => p.options[hook] && !p.proc.exited);
  }

  /** Every busy process fails the scenario, not only the first, and each is flagged for a restart. */
  async waitIdle(deadline?: number) {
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

  /** Before the reset: stop the processes that exited, are still busy or restart every scenario; `all` of them after a blocked reset. */
  async stopForScenario(all: boolean): Promise<Stopped> {
    // A failed scenario skipped waitIdle(). One look, not a wait: it already failed, and a restart ends the work.
    for (const { proc, options } of this.#hooked("idle")) {
      if (this.#busy.has(proc) && (await probeIdle(proc, options.idle!))) this.#busy.delete(proc);
    }
    const restartService = (name: string, service: App) => all || service.exited || this.#busy.has(service) || this.opts.services[name]!.restart === "scenario";
    const stopped: Stopped = {
      app: all || !!this.app.exited || this.#busy.has(this.app) || this.opts.app.restart === "scenario",
      services: [...this.services].filter(([name, service]) => restartService(name, service)),
    };
    await this.#stop(stopped);
    this.#busy.clear();
    return stopped;
  }

  /**
   * After the reset: start what `stopForScenario()` stopped, call the `reset` hooks and mark the `idle`
   * ones busy. `onApp` runs as soon as a new app is up (on a new port, unless a service holds its URL).
   */
  async startForScenario(stopped: Stopped, onApp: () => void) {
    await this.#start(stopped, this.#appPort(), onApp);
    for (const p of this.all) p.beginScenario();
    // Not before the start: a cache filled at boot would hold the pre-reset rows.
    for (const { name, proc, options } of this.#hooked("reset")) {
      await callHook(proc, options.reset!, `${name}.reset`);
    }
    for (const { proc } of this.#hooked("idle")) this.#busy.add(proc);
  }

  /**
   * For `slicetest session`: start the app and services again (`exited`: only those that exited), on the
   * ports they had, so the http client and URLs handed to other processes stay valid. Returns their labels.
   */
  async restart(which: "all" | "exited") {
    const stopped: Stopped = {
      app: which === "all" || !!this.app.exited,
      services: [...this.services].filter(([, s]) => which === "all" || s.exited),
    };
    await this.#stop(stopped);
    const restarted = await this.#start(stopped, this.app.port);
    for (const p of restarted) p.beginScenario();
    return restarted.map((p) => p.label);
  }

  /** Last started first: the services that name the app, the app, then the other services. */
  async #stop({ app, services }: Stopped) {
    const reversed = [...services].reverse();
    for (const [name, service] of reversed) if (this.#afterApp(name)) await service.stop();
    if (app) await this.app.stop();
    for (const [name, service] of reversed) if (!this.#afterApp(name)) await service.stop();
  }

  /** The other services, the app, then the services that name it; each service on the port it had. */
  async #start({ app, services }: Stopped, appPort: number | undefined, onApp?: () => void) {
    const started = await this.#startServices(services.filter(([name]) => !this.#afterApp(name)));
    if (app) {
      this.app = await App.start(this.opts.app, this.opts.root, this.vars, "app", appPort);
      Object.assign(this.vars, appVars(this.app));
      onApp?.();
      started.push(this.app);
    }
    started.push(...(await this.#startServices(services.filter(([name]) => this.#afterApp(name)))));
    return started;
  }

  /** On the ports they had, so the URLs handed to other processes stay valid. */
  async #startServices(services: [string, App][]) {
    const started: App[] = [];
    for (const [name, old] of services) {
      const service = await App.start(this.opts.services[name]!, this.opts.root, this.vars, `service.${name}`, old.port);
      this.services.set(name, service);
      started.push(service);
    }
    return started;
  }

  stopAll() {
    return this.#stop({ app: true, services: [...this.services] });
  }

  assertAlive() {
    for (const p of this.all) {
      const exit = p.exited;
      if (exit) throw new Error(`slicetest: ${p.label} process exited (code ${exit.code}, signal ${exit.signal})\n${p.logs()}`);
    }
  }
}
