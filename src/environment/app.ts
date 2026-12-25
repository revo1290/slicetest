import { waitBudget } from "./deadline.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import http2 from "node:http2";
import { connect, createServer } from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ResolvedProcess } from "../config/config.js";
import { onProcessExit } from "./exit.js";
import { reaper } from "./reaper.js";
import { processLogs, type LogLine } from "../reporting/timeline.js";
import { sleep } from "../util/sleep.js";

type ProcessOptions = ResolvedProcess;

const LOG_LINES = 200;
/** How long to wait for stdout/stderr to drain after the process exits. */
const DRAIN_MS = 100;
const KILL_GRACE_MS = 3000;
const WINDOWS = process.platform === "win32";

type Exit = { code: number | null; signal: NodeJS.Signals | null; error?: Error };

/** The app under test (or one of its `services`), running as a real child process. */
export class App {
  #child: ChildProcess;
  #log: LogLine[] = [];
  /** Lines ever received, so callers can ask for output since a point in time. */
  #lineCount = 0;
  #exit?: Exit;
  #stopped = false;
  /** It accepted a connection on its port once, so a refused one means it is going away. */
  #listened = false;
  #exited: Promise<Exit>;
  #listeners = new Set<(line: string) => void>();
  /** `mark()` at the start of the current scenario. */
  #scenarioMark = 0;

  readonly url: string;

  private constructor(
    child: ChildProcess,
    readonly port: number,
    /** `app`, or `service <name>`, for messages. */
    readonly label: string,
  ) {
    this.#child = child;
    processLogs.set(this, this.#log);
    this.url = `http://127.0.0.1:${port}`;
    for (const stream of [child.stdout!, child.stderr!]) {
      // Keep partial lines (and split multi-byte characters) until the rest arrives.
      const decoder = new StringDecoder("utf8");
      let partial = "";
      const push = (line: string) => {
        if (!line) return;
        this.#log.push({ at: performance.now(), text: line });
        this.#lineCount++;
        if (this.#log.length > LOG_LINES) this.#log.shift();
        for (const listener of this.#listeners) listener(line);
      };
      stream.on("data", (chunk: Buffer) => {
        const lines = (partial + decoder.write(chunk)).split(/\r?\n/);
        partial = lines.pop()!;
        lines.forEach(push);
      });
      stream.on("end", () => push(partial + decoder.end()));
    }
    this.#exited = new Promise((resolve) => {
      const done = (exit: Exit) => {
        this.#exit ??= exit;
        resolve(this.#exit);
      };
      child.on("error", (error) => done({ code: null, signal: null, error }));
      // 'exit' can fire before the output is read; prefer 'close', but don't wait
      // forever when a grandchild still holds the pipes open.
      child.on("exit", (code, signal) => setTimeout(() => done({ code, signal }), DRAIN_MS).unref());
      child.on("close", (code, signal) => done({ code, signal }));
    });
  }

  /**
   * `key` names the process in placeholders and messages: `app`, or
   * `service.<name>` for a service (its port is then `{{service.<name>.port}}`).
   */
  static async start(opts: ProcessOptions, root: string, vars: Record<string, string>, key = "app", fixedPort?: number): Promise<App> {
    // A port can be taken by someone else before the app binds it (another worker, another
    // program). When that is why the app died, try again.
    for (let attempt = 1; ; attempt++) {
      try {
        return await App.#start(opts, root, vars, key, fixedPort);
      } catch (e) {
        const attempts = fixedPort === undefined ? PORT_ATTEMPTS : FIXED_PORT_WAITS_MS.length + 1;
        if (attempt >= attempts || !(e instanceof PortInUse)) throw e;
        // Not a fresh port for a fixed one: others hold its URL. Wait for whoever took it to let go.
        if (fixedPort !== undefined) await sleep(FIXED_PORT_WAITS_MS[attempt - 1]!);
      }
    }
  }

  static async #start(opts: ProcessOptions, root: string, vars: Record<string, string>, key: string, fixedPort?: number) {
    // A restarted service keeps its port, so URLs already handed to other processes stay valid.
    const port = fixedPort ?? (await freePort());
    const startedAt = Date.now();
    vars = { ...vars, [`${key}.port`]: String(port), ...(key === "app" ? { "app.url": `http://127.0.0.1:${port}` } : {}) };
    const env = opts.env ?? { PORT: `{{${key}.port}}`, ...("db.url" in vars ? { DATABASE_URL: "{{db.url}}" } : {}), ...(key === "app" && "app.grpcPort" in vars ? { GRPC_PORT: "{{app.grpcPort}}" } : {}) };
    const child = spawn(interpolate(opts.command, vars, `${key}.command`), {
      shell: true,
      cwd: path.resolve(root, opts.cwd ?? "."),
      env: { ...process.env, ...opts.baseEnv, ...mapValues(env, (v) => interpolate(v, vars, `${key}.env`)) },
      stdio: ["ignore", "pipe", "pipe"],
      // POSIX: own process group, so stop() also kills whatever the shell spawned.
      // Windows: detaching would open a console window; taskkill /T walks the tree instead.
      detached: !WINDOWS,
      windowsHide: true,
    });
    const app = new App(child, port, key === "app" ? "app" : key.replace(/^service\./, "service "));
    running.add(app);
    if (child.pid !== undefined) {
      reaper.add({ kind: "app", id: String(child.pid), startedAt });
      // A gone shell can't be walked to its children any more, and Windows may give its pid to another process.
      if (WINDOWS) child.once("exit", () => reaper.delete("app", String(child.pid)));
    }
    try {
      await app.#waitReady(opts);
      // A path or gRPC readiness check was answered on the port; the probe would miss an app already going away.
      app.#listened = (!!opts.ready && !("log" in opts.ready)) || (await probePort(port, 0)) === "open";
    } catch (e) {
      await app.stop();
      if (app.#exit && ADDRESS_IN_USE.test(app.logs())) throw new PortInUse((e as Error).message);
      throw e;
    }
    return app;
  }

  get exited() {
    return this.#exit;
  }

  /**
   * The exit event is delivered asynchronously, so a crash caused by the last
   * request may not be visible yet. Give it a moment before trusting `exited`.
   * Windows reports it later (the process runs under cmd.exe), so it waits longer.
   */
  async settle(ms = WINDOWS ? 100 : 20) {
    if (this.#exit) return this.#exit;
    // A crashed process stops serving its port before its exit event arrives, which took over 100 ms on a
    // loaded Windows runner; the crash was then blamed on the next scenario.
    const [, port] = await Promise.all([this.#waitExit(ms), this.#listened ? probePort(this.port, ms) : undefined]);
    if (!this.#exit && port === "gone") await this.#waitExit(KILL_GRACE_MS);
    return this.#exit;
  }

  async #waitExit(ms: number) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.#exited, new Promise((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** The app's recent output (last 200 lines), or only what it printed after `since` (a value from `mark()`). */
  logs(since?: number) {
    const n = since === undefined ? this.#log.length : Math.min(this.#lineCount - since, this.#log.length);
    return n > 0 ? this.#log.slice(-n).map((line) => line.text).join("\n") : "";
  }

  mark() {
    return this.#lineCount;
  }

  /** What the process printed during the current scenario. */
  scenarioLogs() {
    return this.logs(this.#scenarioMark);
  }

  /** Called before each scenario; `waitForLog()` only looks at output after this point. */
  beginScenario() {
    this.#scenarioMark = this.#lineCount;
    return this.#scenarioMark;
  }

  /**
   * Wait until the process prints a line matching `pattern` during the current
   * scenario (lines printed earlier in the scenario count). Resolves with the line.
   *
   * ```ts
   * await http.post("/orders", { ... });
   * await service("worker").waitForLog(/order \d+ shipped/);
   * ```
   */
  async waitForLog(pattern: string | RegExp, timeout = 5000): Promise<string> {
    const { ms, note } = waitBudget(timeout);
    const re = typeof pattern === "string" ? new RegExp(escapeRegExp(pattern)) : new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
    const n = Math.min(this.#lineCount - this.#scenarioMark, this.#log.length);
    const seen = n > 0 ? this.#log.slice(-n).find((l) => re.test(l.text)) : undefined;
    if (seen !== undefined) return seen.text;
    return new Promise((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(timer);
        this.#listeners.delete(listener);
        fn();
      };
      const listener = (line: string) => {
        if (re.test(line)) done(() => resolve(line));
      };
      const timer = setTimeout(
        () => done(() => reject(new Error(`slicetest: ${this.label} printed no line matching ${re} within ${ms}ms${note}. Output during this scenario:\n${this.logs(this.#scenarioMark) || "(none)"}`))),
        ms,
      );
      this.#listeners.add(listener);
    });
  }

  /**
   * POSIX: SIGTERM the whole process group, then SIGKILL whatever is left (including orphaned grandchildren).
   * Windows has no signals to ask politely with, so the tree is terminated at once.
   */
  async stop() {
    running.delete(this);
    // Not signalling again: a process group id can be reused once the first stop has reaped it.
    if (this.#stopped) return;
    this.#stopped = true;
    const pid = this.#child.pid;
    if (pid === undefined) return;
    if (WINDOWS) {
      if (!this.#exit) killTree(pid);
      await this.settle(KILL_GRACE_MS);
      reaper.delete("app", String(pid));
      return;
    }
    if (!this.#exit) {
      killGroup(pid, "SIGTERM");
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#exited, new Promise((r) => (timer = setTimeout(r, KILL_GRACE_MS)))]);
      clearTimeout(timer);
    }
    killGroup(pid, "SIGKILL");
    reaper.delete("app", String(pid));
  }

  /** Synchronous last resort for process exit. */
  killNow() {
    const pid = this.#child.pid;
    if (pid === undefined) return;
    if (WINDOWS) killTree(pid);
    else killGroup(pid, "SIGKILL");
  }

  async #waitReady(opts: ProcessOptions) {
    const timeout = opts.readyTimeout ?? 30_000;
    const deadline = Date.now() + timeout;
    const ready = opts.ready;
    // A service without `ready` (e.g. a queue worker) counts as ready once it's spawned.
    if (!ready) return;
    // The last thing the readiness check saw, for the message when time runs out.
    let status: number | undefined;
    let slow = false;
    let logSeen = false;
    let onLine: ((line: string) => void) | undefined;
    if ("log" in ready) {
      // Drop g/y so test() doesn't keep state between lines.
      const pattern = new RegExp(ready.log, ready.flags.replace(/[gy]/g, ""));
      logSeen = this.#log.some((l) => pattern.test(l.text));
      onLine = (line) => (logSeen ||= pattern.test(line));
      this.#listeners.add(onLine);
    }
    try {
      while (Date.now() < deadline) {
        if (this.#exit) {
          const why = this.#exit.error ? this.#exit.error.message : `code ${this.#exit.code}, signal ${this.#exit.signal}`;
          throw new Error(`slicetest: ${this.label} exited before becoming ready (${why})\n${this.logs()}`);
        }
        if ("log" in ready) {
          if (logSeen) return;
        } else if ("grpc" in ready) {
          if ((await http2Answers(this.port)) && !this.#exit) return;
        } else {
          try {
            const res = await fetch(this.url + ready.path, { signal: AbortSignal.timeout(1000) });
            await res.body?.cancel();
            status = res.status;
            // Our child may not own the port yet if something else grabbed it; only trust a live child.
            if (res.status < 500 && !this.#exit) return;
          } catch (e) {
            status = undefined;
            slow = (e as Error).name === "TimeoutError";
          }
        }
        await sleep(50);
      }
      const why = await this.#notReady(ready, status, slow);
      throw new Error(`slicetest: ${this.label} did not become ready within ${timeout}ms: ${why}\n${this.logs()}`);
    } finally {
      if (onLine) this.#listeners.delete(onLine);
    }
  }

  async #notReady(ready: NonNullable<ProcessOptions["ready"]>, status: number | undefined, slow: boolean) {
    const key = this.label.replace(/^service /, "services.");
    if ("log" in ready) return `no line of its output matched ${key}.ready.log /${ready.log}/${ready.flags}`;
    const url = "path" in ready ? this.url + ready.path : undefined;
    if (status !== undefined) return `GET ${url} answered ${status}. ${key}.ready.path has to answer below 500`;
    const at = `${this.port}`;
    if ((await probePort(this.port, 0)) === "gone") {
      // Node resolves "localhost" to ::1 first on some systems, and such a server takes no IPv4 connection.
      if ((await probePort(this.port, 0, "::1")) === "open") {
        return `it answers on [::1]:${at} but not on 127.0.0.1:${at}, where slicetest calls it. Listen on 127.0.0.1 or 0.0.0.0, not "localhost"`;
      }
      const given = this.label === "app" ? "{{app.port}}" : `{{${key.replace(/^services/, "service")}.port}}`;
      return `nothing ${url ? `answered GET ${url}` : `is listening on port ${at}`}. It has to listen on port ${at}, which ${given} stands for in ${key}.env`;
    }
    if (!url) return `port ${at} is open but doesn't answer as a gRPC server`;
    return slow ? `GET ${url} did not respond within 1000ms` : `GET ${url} got no HTTP response`;
  }
}

/** The port completes an HTTP/2 handshake (the server's SETTINGS arrive), as a gRPC server's does once it serves. */
function http2Answers(port: number) {
  return new Promise<boolean>((resolve) => {
    const session = http2.connect(`http://127.0.0.1:${port}`);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      session.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 1000);
    session.once("remoteSettings", () => done(true));
    session.once("error", () => done(false));
    session.once("close", () => done(false));
  });
}

/** Apps still running, killed synchronously if the worker exits without tearing down. */
const running = new Set<App>();
onProcessExit(() => {
  for (const app of running) app.killNow();
});

/** Windows: terminate the shell and everything it started. Synchronous so it also works on process exit. */
/** End a detached process and everything it started: its process group on POSIX, its tree on Windows. */
export function killProcessTree(pid: number) {
  if (WINDOWS) killTree(pid);
  else killGroup(pid, "SIGKILL");
}

function killTree(pid: number) {
  spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}

function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone.
  }
}

/** Whether a process's command or environment names the app (`{{app.url}}`, `{{app.port}}`), so it has to start after it. */
export function usesApp(p: { command: string; cwd?: string; env?: Record<string, string> }) {
  return [p.command, ...Object.values(p.env ?? {})].some((v) => /\{\{\s*app\.(url|port)\s*\}\}/.test(String(v)));
}

export function interpolate(template: string, vars: Record<string, string>, where = "app.env") {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key: string) => {
    if (!(key in vars)) {
      throw new Error(`slicetest: unknown placeholder {{${key}}} in ${where}. Available: ${Object.keys(vars).map((k) => `{{${k}}}`).join(", ")}`);
    }
    return vars[key]!;
  });
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mapValues<T, U>(obj: Record<string, T>, fn: (v: T) => U) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fn(v)]));
}

const PORT_ATTEMPTS = 3;
const FIXED_PORT_WAITS_MS = [100, 200, 400, 800, 1600];
/** How Node, Python, Go, Ruby, the JVM and others report a port that is taken. */
const ADDRESS_IN_USE = /EADDRINUSE|address already in use|Address in use|BindException/i;

class PortInUse extends Error {}

/**
 * Connects and holds the connection for `holdMs`: "gone" if it is refused, reset or closed meanwhile (a dying
 * process may still accept for a moment). A slow connect counts as "open", so a live process is never waited for.
 */
function probePort(port: number, holdMs: number, host = "127.0.0.1"): Promise<"open" | "gone"> {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    let timer: NodeJS.Timeout | undefined;
    const done = (result: "open" | "gone") => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(500, () => done("open"));
    socket.on("connect", () => {
      socket.setTimeout(0);
      timer = setTimeout(() => done("open"), holdMs);
    });
    socket.on("error", () => done("gone"));
    socket.on("close", () => done("gone"));
  });
}

/** Ports this process has handed out; the OS may offer one again before the app has bound it. */
const handedOut = new Set<number>();

export async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.unref();
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const { port } = srv.address() as { port: number };
        srv.close(() => resolve(port));
      });
    });
    if (!handedOut.has(port)) {
      handedOut.add(port);
      return port;
    }
  }
}
