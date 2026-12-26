import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseConfigText } from "../config/config-file.js";
import { killProcessTree } from "../environment/app.js";
import { compatStart } from "../cli/cli-run.js";
import { loadVitest } from "../cli/vitest-support.js";
import { CONFIG_NAMES, type SlicetestOptions } from "../config/config.js";
import { machineJson } from "../reporting/machine-output.js";
import { formatReport, type RequestReport } from "../reporting/session-report.js";
import { SESSION_ENV, type SessionSetup } from "./session.js";
import { sleep } from "../util/sleep.js";

const ext = path.extname(fileURLToPath(import.meta.url));
const testFile = fileURLToPath(new URL(`./session-file${ext}`, import.meta.url));
const cliFile = fileURLToPath(new URL(`../cli${ext}`, import.meta.url));

/** What `session start` leaves for the other session commands. */
export interface SessionState {
  url: string;
  token: string;
  app: string;
  pid?: number;
  config?: string;
  log?: string;
  /** What the start-up said that a detached session would otherwise only have in its log. */
  notes?: string[];
}

export const SESSION_HELP = `Usage: slicetest session <command> [options]

Starts the database, stubs, services and app as a run does and keeps them running,
so each request reports what it did. Save the requests as a scenario when they're right.

  start                         Start everything and return once the app is ready
  request <METHOD> <path>       Send a request; prints the response and, for this request only,
                                database changes, stub calls, SQL, mail and app output
      --json <json>             JSON body          --form <a=1&b=2>  form body
      --body <text>             raw body           -H, --header <Name: value> (repeat)
      --auth                    bearer token from the \`auth\` issuer (--claims <json> for its claims)
      {{last.json.<path>}}      in any of these: that value of an earlier response, e.g. a token
                                the report hides: -H "authorization: Bearer {{last.json.access_token}}"
  request gRPC <pkg.Service/Method>  Call the app's gRPC API (\`grpc\` in the config): --json is the
                                message, -H the metadata
  stub <name> <METHOD> <path>   Answer these calls on a stub: --status <n> --json <json> | --body <text>,
                                -H <Name: value>, --times <n>
  stub <name> gRPC <pkg.Service/Method>  On a gRPC stub: --json is the reply message (a list for a
                                stream), --status UNAVAILABLE answers with that error, -H the metadata
  make <table> [<json>]         Insert a row that fits the schema, with these columns (--count <n>)
  db <table>                    Show a table's rows (--where <json>, --limit <n>), or --sql <query>
  reset                         Empty the database (and seed), clear stubs and cookies, forget the requests
  save <name>                   Write the steps since start / reset to scenarios/<name>.scenario.yaml
                                (--out <file>, --force)
  status                        Whether a session runs, and where
  stop                          Stop everything

Options:
  -c, --config <file>  Config file (default: ${CONFIG_NAMES.join(" / ")} in the current directory)
      --format json    Print what the command returns as JSON
`;

const OPTIONS = {
  config: { type: "string", short: "c" },
  json: { type: "string" },
  form: { type: "string" },
  body: { type: "string" },
  header: { type: "string", short: "H", multiple: true },
  auth: { type: "boolean" },
  claims: { type: "string" },
  status: { type: "string" },
  times: { type: "string" },
  count: { type: "string" },
  where: { type: "string" },
  limit: { type: "string" },
  sql: { type: "string" },
  out: { type: "string" },
  force: { type: "boolean" },
  format: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/** Where the running session of the project at `root` is described. */
export function sessionFile(root: string) {
  return path.join(root, "node_modules", ".cache", "slicetest", "session.json");
}

/** One session command, as the CLI and the MCP server both give it. */
export type SessionAction =
  | { command: "start" }
  | { command: "stop" }
  | { command: "status" }
  | { command: "reset" }
  | { command: "request"; method: string; path: string; json?: unknown; form?: string; body?: string; headers?: Record<string, string>; auth?: true | Record<string, unknown> }
  | { command: "stub"; name: string; method: string; path: string; status?: number | string; body?: unknown; headers?: Record<string, string>; times?: number }
  | { command: "make"; table: string; rows?: Record<string, unknown> | Record<string, unknown>[]; count?: number }
  /** `readOnly`: `sql` must be one statement that only reads. */
  | { command: "db"; table?: string; sql?: string; where?: Record<string, unknown>; limit?: number; readOnly?: boolean }
  /** `confine`: only a `*.scenario.yaml` inside the project may be written. */
  | { command: "save"; name: string; out?: string; force?: boolean; confine?: boolean };

/** What a command returns: `value` for `--format json` and tools (schema/session-output.schema.json), `text` as the CLI prints it, `ok` false for a request without a response. */
export interface SessionResult {
  value: object;
  text: string;
  ok: boolean;
}

/** Run one session command for the config at `configPath`. Usage errors and a missing session throw. */
export async function runSessionAction(configPath: string, action: SessionAction): Promise<SessionResult> {
  const root = path.dirname(configPath);
  const done = (value: object, text: string, ok = true): SessionResult => ({ value, text, ok });
  if (action.command === "start") {
    const state = await startSession(configPath);
    const { token: _, ...shown } = state;
    return done(shown, `Session running. The app is at ${state.app}.\nSend requests with: npx slicetest session request GET /path\nStop it with: npx slicetest session stop\n${(state.notes ?? []).map((n) => `${n}\n`).join("")}`);
  }
  if (action.command === "stop") {
    const stopped = await stopSession(root);
    return done({ stopped }, stopped ? "Session stopped.\n" : "No session was running.\n");
  }

  const state = await readState(root);
  if (!state) throw new Error(`slicetest session: no session is running for ${path.relative(process.cwd(), configPath) || configPath}. Start one with: npx slicetest session start`);
  const call = <T>(name: string, payload: Record<string, unknown> = {}) => control<T>(state, name, payload);

  switch (action.command) {
    case "status": {
      const status = await call<{ url: string; app: string; stubs: Record<string, string>; steps: number }>("status");
      const stubs = Object.entries(status.stubs).map(([n, u]) => `  stub ${n}: ${u}`);
      return done(
        { ...status, pid: state.pid, log: state.log },
        `Session running (pid ${state.pid}). The app is at ${status.app}.\n${stubs.length ? `${stubs.join("\n")}\n` : ""}${status.steps} step(s) since start or the last reset. Log: ${state.log}\n`,
      );
    }
    case "request": {
      const { command: _, ...payload } = action;
      if (!payload.method || !payload.path) throw new Error("slicetest session: request needs a method and a path, e.g. npx slicetest session request POST /polls --json '{\"title\":\"Tea?\"}'");
      if ([payload.json, payload.form, payload.body].filter((v) => v !== undefined).length > 1) throw new Error("slicetest session: give one body: json, form or body");
      if (/^grpc$/i.test(payload.method) && (payload.form !== undefined || payload.body !== undefined || payload.auth)) throw new Error("slicetest session: a gRPC request takes its message as --json and its metadata as -H");
      const report = await call<RequestReport>("request", payload);
      return done(report, formatReport(report), !!report.response || !!report.grpc);
    }
    case "stub": {
      const { command: _, ...payload } = action;
      if (!payload.name || !payload.method || !payload.path) throw new Error("slicetest session: stub needs a stub name, a method and a path, e.g. npx slicetest session stub slack POST /hook --status 200");
      const result = await call<{ stub: string; routes: string[] }>("stub", payload);
      return done(result, `Stub ${result.stub} answers: ${result.routes.join(", ")}\n`);
    }
    case "make": {
      const { command: _, ...payload } = action;
      if (!payload.table) throw new Error("slicetest session: make needs a table, e.g. npx slicetest session make polls '{\"title\":\"Tea?\"}'");
      const result = await call<{ rows: unknown[] }>("make", payload);
      return done(result, `${result.rows.map((r) => `${payload.table}: ${JSON.stringify(r)}`).join("\n")}\n`);
    }
    case "db": {
      const { command: _, ...payload } = action;
      const result = await call<{ rows: unknown[]; note?: string }>("db", payload);
      const rows = result.rows.length ? `${result.rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "(no rows)\n";
      return done(result, result.note ? `${rows}${result.note}\n` : rows);
    }
    case "reset":
      return done(await call("reset"), "Reset: the database is back to the migrated schema (and seed), stubs and cookies are cleared.\n");
    case "save": {
      const { command: _, ...payload } = action;
      if (!payload.name) throw new Error("slicetest session: save needs a name, e.g. npx slicetest session save polls-create");
      const result = await call<{ file: string; run: string; summary: { requests: number; stubs: number; tables: string[]; unanswered: string[]; secrets?: string[] } }>("save", payload);
      const s = result.summary;
      return done(
        result,
        `Wrote ${path.relative(process.cwd(), result.file)}: ${s.requests} request(s), changes in ${s.tables.length ? s.tables.join(", ") : "no tables"}.\n` +
          (s.unanswered.length ? `Calls no stub answered (see the file's header): ${s.unanswered.join(", ")}\n` : "") +
          (s.secrets?.length ? `Set these environment variables before replay: ${s.secrets!.join("; ")}\n` : "") +
          "Its expectations are what the app answered: review them before committing.\n" +
          `Run it with: ${result.run}\n`,
      );
    }
  }
}

/** The config a session command is for: `--config`, else the first of CONFIG_NAMES in the current directory. */
export function sessionConfig(file?: string) {
  const configPath = file ? path.resolve(file) : CONFIG_NAMES.map((n) => path.resolve(n)).find((p) => existsSync(p));
  if (!configPath || !existsSync(configPath)) throw new Error(`slicetest session: no config found${file ? ` at ${file}` : ""}. Run "npx slicetest init" to create ${CONFIG_NAMES[0]}, or pass --config <file>.`);
  return configPath;
}

/** `npx slicetest session …`. */
export async function sessionCommand(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (e) {
    throw new Error(`slicetest session: ${(e as Error).message} (see npx slicetest session --help)`);
  }
  const { values, positionals } = parsed;
  const [command, ...args] = positionals;
  if (values.help || !command) {
    process.stdout.write(SESSION_HELP);
    return;
  }
  if (values.format !== undefined && values.format !== "json" && values.format !== "text") throw new Error(`slicetest session: --format takes json or text, got "${values.format}"`);
  const configPath = sessionConfig(values.config);
  if (command === "serve") return serveFromEnv(configPath);
  const result = await runSessionAction(configPath, cliAction(command, args, values));
  process.stdout.write(values.format === "json" ? `${machineJson(result.value)}\n` : result.text);
  if (!result.ok) process.exitCode = 1;
}

function cliAction(command: string, args: string[], values: ReturnType<typeof parseArgs<{ args: string[]; allowPositionals: true; options: typeof OPTIONS }>>["values"]): SessionAction {
  switch (command) {
    case "start":
    case "stop":
    case "status":
    case "reset":
      return { command };
    case "request": {
      const [method = "", target = ""] = args;
      return {
        command,
        method,
        path: target,
        headers: headers(values.header),
        ...(values.json !== undefined ? { json: json(values.json, "--json") } : {}),
        ...(values.form !== undefined ? { form: values.form } : {}),
        ...(values.body !== undefined ? { body: values.body } : {}),
        ...(values.auth || values.claims ? { auth: values.claims ? (json(values.claims, "--claims") as Record<string, unknown>) : true } : {}),
      };
    }
    case "stub": {
      const [name = "", method = "", route = ""] = args;
      if (values.json !== undefined && values.body !== undefined) throw new Error("slicetest session: give the reply one body: --json or --body");
      return {
        command,
        name,
        method,
        path: route,
        // A gRPC stub's error status is a name (UNAVAILABLE) or its code.
        status: values.status === undefined ? 200 : /^grpc$/i.test(method) && !/^\d+$/.test(values.status) ? values.status : whole(values.status, "--status"),
        ...(values.json !== undefined ? { body: json(values.json, "--json") } : values.body !== undefined ? { body: values.body } : {}),
        ...(values.header?.length ? { headers: headers(values.header) } : {}),
        ...(values.times !== undefined ? { times: whole(values.times, "--times") } : {}),
      };
    }
    case "make": {
      const [table = "", rows] = args;
      return { command, table, ...(rows !== undefined ? { rows: json(rows, "the row") as Record<string, unknown> } : {}), ...(values.count !== undefined ? { count: whole(values.count, "--count") } : {}) };
    }
    case "db":
      return {
        command,
        ...(values.sql !== undefined ? { sql: values.sql } : { table: args[0] }),
        ...(values.where !== undefined ? { where: json(values.where, "--where") as Record<string, unknown> } : {}),
        ...(values.limit !== undefined ? { limit: whole(values.limit, "--limit") } : {}),
      };
    case "save":
      return { command, name: args[0] ?? "", ...(values.out ? { out: path.resolve(values.out) } : {}), ...(values.force ? { force: true } : {}) };
    default:
      throw new Error(`slicetest session: unknown command "${command}" (see npx slicetest session --help)`);
  }
}

/** The worker side, run in this process: Vitest with the session's one test file. Resolves when the session ends. */
export async function serveSession(configPath: string, options: SlicetestOptions, setup: SessionSetup) {
  const startVitest = compatStart(await loadVitest());
  const { slicetestPlugin } = await import("../runner/vitest-plugin.js");
  const include = [testFile.replace(/\\/g, "/")];
  const vitest = await startVitest(
    [],
    // The setup goes to the workers only: in this process's environment, `build` and migration commands would get the token.
    { config: false, root: path.dirname(configPath), include, exclude: [], watch: false, run: true, env: { [SESSION_ENV]: JSON.stringify(setup) } },
    // `include` as the plugin's own too: it would otherwise add the project's scenario files to the session's.
    { plugins: [slicetestPlugin(options, { include })] },
  );
  await vitest?.close();
}

/** `session serve`: what `session start` runs in the background, with the setup in the environment. */
async function serveFromEnv(configPath: string) {
  const setup = JSON.parse(process.env[SESSION_ENV] ?? "null") as SessionSetup | null;
  if (!setup) throw new Error("slicetest session: serve is run by `npx slicetest session start`");
  const { include: _, ...options } = parseConfigText<SlicetestOptions & { include?: unknown }>(await readFile(configPath, "utf8"), configPath);
  delete process.env[SESSION_ENV];
  await serveSession(configPath, options, setup);
}

/** Wait for the worker to listen, or for `ended` (the session stopped before it was ready). */
export async function waitForSession(stateFile: string, ended: Promise<unknown>) {
  let done = false;
  ended.then(
    () => (done = true),
    () => (done = true),
  );
  for (;;) {
    if (existsSync(stateFile)) {
      try {
        const state = JSON.parse(await readFile(stateFile, "utf8")) as { url?: string; app?: string; notes?: string[] };
        if (state.url && state.app) return { url: state.url, app: state.app, ...(state.notes ? { notes: state.notes } : {}) };
      } catch {
        // Partly written; read it again.
      }
    }
    if (done) throw new Error("slicetest session: the session ended before the app was ready");
    await sleep(100);
  }
}

/** Send one control request; a failure comes back as an Error with the session's message. */
export async function control<T = unknown>(state: Pick<SessionState, "url" | "token">, action: string, payload: Record<string, unknown> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${state.url}/${action}`, { method: "POST", headers: { authorization: `Bearer ${state.token}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
  } catch (e) {
    throw new Error(`slicetest session: the session at ${state.url} doesn't answer (${(e as Error).message}). Start it again with: npx slicetest session stop && npx slicetest session start`);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error?.startsWith("slicetest") ? body.error : `slicetest session: ${action}: ${body.error ?? res.status}`);
  return body as T;
}

/** Start the session in the background and return once its app is ready. */
export async function startSession(configPath: string): Promise<SessionState> {
  const root = path.dirname(configPath);
  const file = sessionFile(root);
  const running = await readState(root);
  if (running && running.pid && alive(running.pid)) {
    throw new Error(`slicetest session: a session is already running for this project (pid ${running.pid}, app at ${running.app}). Stop it first: npx slicetest session stop`);
  }
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const log = path.join(dir, "session.log");
  const setup: SessionSetup = { stateFile: path.join(dir, "session-ready.json"), token: randomBytes(24).toString("hex"), configFile: configPath };
  await rm(setup.stateFile, { force: true });
  await rm(file, { force: true });
  // The log holds the app's output: a new file, readable by its owner only.
  await rm(log, { force: true });
  const out = openSync(log, "w", 0o600);
  let child;
  try {
    // Detached, so it outlives this command; its own process group, so `stop` can end what it started.
    child = spawn(process.execPath, [cliFile, "session", "serve", "--config", configPath], {
      cwd: root,
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, [SESSION_ENV]: JSON.stringify(setup) },
      windowsHide: true,
    });
  } finally {
    closeSync(out);
  }
  const ended = new Promise((resolve) => child.once("exit", resolve));
  child.unref();
  let ready;
  try {
    ready = await waitForSession(setup.stateFile, ended);
  } catch (e) {
    const tail = (await readFile(log, "utf8").catch(() => "")).trim().split("\n").slice(-60).join("\n");
    throw new Error(`${(e as Error).message}. Its output (${log}):\n${tail}`);
  }
  const state: SessionState = { ...ready, token: setup.token, pid: child.pid, config: configPath, log };
  // It holds the control token, which runs requests and SQL: its owner only (`rm` above, as `mode` only applies to a new file).
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  return state;
}

/** Stop the session of the project at `root`. False when none was running. */
export async function stopSession(root: string) {
  const state = await readState(root);
  if (!state) return false;
  await control(state, "stop").catch(() => {});
  const pid = state.pid;
  if (pid) {
    const deadline = Date.now() + 60_000;
    while (alive(pid) && Date.now() < deadline) await sleep(200);
    if (alive(pid)) killProcessTree(pid);
  }
  await rm(sessionFile(root), { force: true });
  return true;
}

async function readState(root: string): Promise<SessionState | undefined> {
  try {
    return JSON.parse(await readFile(sessionFile(root), "utf8")) as SessionState;
  } catch {
    return undefined;
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function json(text: string, what: string) {
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new Error(`slicetest session: ${what} isn't JSON (${(e as Error).message}): ${text}`);
  }
}

function whole(text: string, what: string) {
  if (!/^\d+$/.test(text)) throw new Error(`slicetest session: ${what} takes a whole number, got "${text}"`);
  return Number(text);
}

function headers(list: string[] = []) {
  return Object.fromEntries(
    list.map((h) => {
      const i = h.indexOf(":");
      if (i <= 0) throw new Error(`slicetest session: --header takes "Name: value", got "${h}"`);
      return [h.slice(0, i).trim(), h.slice(i + 1).trim()];
    }),
  );
}
