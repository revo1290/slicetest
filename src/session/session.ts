import { existsSync } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { ResolvedOptions } from "../config/config.js";
import { readOnlyNote } from "../database/db.js";
import { buildAll } from "../environment/build.js";
import { buildScenario, lookupJson, loosen, type Entry, type Exchange } from "../scenario-yaml/recorded-scenario.js";
import type { GrpcStatus } from "../protocols/grpc.js";
import type { Runtime } from "../runner/runtime.js";
import { redactReport, type RequestReport } from "../reporting/session-report.js";
import { classifyChange, gitIgnored, restartInputs, sourceTimes } from "../runner/watch.js";
import { sleep } from "../util/sleep.js";

/**
 * `npx slicetest session`: the app, its database and stubs started as for a run and kept running as one
 * long scenario, answering a control URL. Each request reports what it did; `save` writes the requests
 * since the last reset as a YAML scenario.
 */

/** Passed from `session start` to the worker through the environment. */
export interface SessionSetup {
  /** Written by the worker: `{ url, app, notes? }` once the control URL listens. */
  stateFile: string;
  /** Every control request carries it (`authorization: Bearer …`). */
  token: string;
  /** The slicetest config the session was started from: a change to it needs a new session. */
  configFile?: string;
}

export const SESSION_ENV = "SLICETEST_SESSION";

/** How long a request waits for `app.idle` before reporting what it has. */
const IDLE_MS = 30_000;
/** Lets the last statements and calls the response started arrive before they are read. */
const SETTLE_MS = 25;

class SessionError extends Error {}

export async function runSession(runtime: Runtime, opts: ResolvedOptions, setup: SessionSetup) {
  const ctx = runtime.context();
  const redactor = runtime.redactor;
  let entries: Entry[] = [];
  const source = new SourceChanges(opts, setup.configFile ? [setup.configFile] : []);
  await source.start();

  /** Before a request: apply source changes and bring back processes that exited. */
  const refresh = async (): Promise<{ notes: string[]; error?: string }> => {
    const { app, restart } = await source.changes();
    const notes = restart.map((reason) => `${reason}; stop the session and start it again to apply it`);
    const exited = [runtime.app, ...runtime.services.values()].filter((p) => p.exited).map((p) => p.label);
    if (!app.length && !exited.length) return { notes };
    const builds = [opts.app, ...Object.values(opts.services)].some((p) => p.build);
    if (app.length && builds) {
      const error = await buildAll(opts).then(() => undefined, (e: Error) => e.message);
      if (error) return { notes, error: `${named(app)} changed and the build failed, so the request wasn't sent:\n${error}` };
    }
    const restarted = await runtime.restart(app.length ? "all" : "exited");
    notes.push(app.length ? `${named(app)} changed; ${builds ? "rebuilt and " : ""}restarted the ${restarted.join(", ")}` : `the ${exited.join(", ")} had exited; restarted it`);
    return { notes };
  };

  /** After a request: wait for its effects, then report what happened since `mark`. */
  const finish = async (report: RequestReport, mark: ReturnType<Runtime["mark"]>) => {
    await sleep(SETTLE_MS);
    const busy = await runtime.settle(IDLE_MS);
    if (busy) report.busy = `${busy}\nEffects the app finishes later may be missing from this report.`;
    if (!opts.db.none) {
      try {
        report.changes = await ctx.db.changes();
      } catch (e) {
        report.notes.push(`database changes unavailable: ${(e as Error).message}`);
      }
    }
    Object.assign(report, runtime.since(mark));
    return redactReport(report, redactor);
  };

  /** `request gRPC package.Service/Method`: `json` is the message, `headers` the metadata. */
  const grpcRequest = async (p: Record<string, any>, method: string, report: RequestReport) => {
    if (p.form !== undefined || p.body !== undefined || p.auth) throw new SessionError("a gRPC request takes its message as json and its metadata as headers");
    const mark = runtime.mark();
    if (!opts.db.none) await ctx.db.checkpoint();
    try {
      const res = await ctx.grpc.call(method, p.json ?? {}, { metadata: p.headers });
      report.grpc = { status: res.status, ...(res.statusMessage ? { statusMessage: res.statusMessage } : {}), messages: res.messages, metadata: res.metadata, durationMs: res.durationMs };
      const streams = ctx.grpc.proto.method(method)?.serverStreaming;
      const expect = {
        ...(res.status !== "OK" ? { status: res.status } : {}),
        ...(streams ? { messages: redactor.expectation(loosen(res.messages)) } : res.message !== undefined ? { message: redactor.expectation(loosen(res.message)) } : {}),
      };
      const values = Object.fromEntries(Object.entries((res.message ?? {}) as Record<string, unknown>).map(([k, v]) => [`message.${k}`, v]));
      entries.push({ step: { grpc: method, ...(p.json !== undefined ? { message: p.json } : {}), ...(p.headers && Object.keys(p.headers).length ? { metadata: p.headers } : {}), ...(Object.keys(expect).length ? { expect } : {}) }, values });
    } catch (e) {
      report.error = (e as Error).message;
    }
    return finish(report, mark);
  };

  /** `stub <name> gRPC package.Service/Method`: `body` is the reply message (a list for a stream), a non-OK `status` fails the call. */
  const grpcStub = (name: string, method: string, status: number | string, body: unknown, metadata: Record<string, string> | undefined, times: number | undefined) => {
    const stub = ctx.stub(name);
    if (!stub.proto) throw new SessionError(`stub ${name} isn't a gRPC stub: give it { grpc: { proto } } in the config, or stub it with METHOD /path`);
    const m = stub.proto.require(method, `session stub ${name}`);
    const failing = status !== 200 && status !== "OK" && status !== 0;
    const answer = failing ? { fail: status as GrpcStatus, ...(metadata ? { metadata } : {}) } : { ...(m.serverStreaming ? { stream: (body ?? []) as unknown[] } : { message: body ?? {} }), ...(metadata ? { metadata } : {}) };
    let builder = stub.grpc(m.key);
    if (times !== undefined) builder = builder.times(times);
    try {
      builder.answer(answer);
    } catch (e) {
      throw new SessionError((e as Error).message.replace(/^slicetest: /, ""));
    }
    const saved = failing ? { fail: metadata ? { status, metadata } : status } : { reply: answer };
    entries.push({ step: { stub: name, grpc: m.key, ...saved, ...(times !== undefined ? { times } : {}) } });
    return { stub: name, routes: stub.describeRoutes().map((r) => redactor.text(r)) };
  };

  const actions: Record<string, (p: Record<string, any>) => Promise<unknown>> = {
    async status() {
      return { url, app: runtime.app.url, stubs: Object.fromEntries([...runtime.stubs].map(([n, s]) => [n, s.url])), steps: entries.length };
    },

    async request(raw) {
      const method0 = String(raw.method ?? "GET").toUpperCase();
      // Shown as asked, before references are filled in: the report never holds what they stand for.
      const asked = String(raw.path ?? "/");
      const p = references(raw, entries);
      const method = String(p.method ?? "GET").toUpperCase();
      const target = String(p.path ?? "/");
      const report: RequestReport = { request: { method: method0 === "GRPC" ? "gRPC" : method0, path: asked }, notes: [], changes: {}, stubCalls: [], stubErrors: [], contract: [], mail: [], unstubbedHosts: [], blockedHosts: [], exits: [], output: { app: "", services: {} } };
      const { notes, error } = await refresh();
      report.notes = notes;
      if (error) return redactReport({ ...report, error }, redactor);
      if (method === "GRPC") return grpcRequest(p, target, report);

      const headers: Record<string, string> = Object.fromEntries(Object.entries(p.headers ?? {}).map(([k, v]) => [k, String(v)]));
      if (p.auth) Object.assign(headers, ctx.auth.header(p.auth === true ? {} : p.auth));
      let body: unknown;
      let contentType: string | undefined;
      if (p.json !== undefined) [body, contentType] = [p.json, "application/json"];
      else if (p.form !== undefined) {
        body = String(p.form);
        contentType = "application/x-www-form-urlencoded";
        if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["content-type"] = contentType;
      } else if (p.body !== undefined) {
        body = String(p.body);
        contentType = Object.entries(headers).find(([h]) => h.toLowerCase() === "content-type")?.[1];
      }

      const mark = runtime.mark();
      if (!opts.db.none) await ctx.db.checkpoint();
      try {
        const res = await runtime.http.request(method, target, body, { headers });
        const shown: Record<string, string> = {};
        for (const h of ["content-type", "location"]) if (res.headers.get(h)) shown[h] = res.headers.get(h)!;
        const cookies = res.headers.getSetCookie().map((c) => c.split("=")[0]!.trim());
        if (cookies.length) shown["set-cookie"] = cookies.join(", ");
        report.response = { status: res.status, durationMs: res.durationMs, headers: shown, text: res.text, ...(res.json !== undefined ? { json: res.json } : {}) };
        const exchange: Exchange = {
          method,
          path: target,
          contentType,
          body: body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body),
          status: res.status,
          responseType: res.headers.get("content-type") ?? undefined,
          response: res.text,
          ...(p.headers && Object.keys(p.headers).length ? { headers: p.headers } : {}),
          ...(p.auth ? { auth: p.auth } : {}),
        };
        entries.push(exchange);
      } catch (e) {
        report.error = (e as Error).message;
      }
      return finish(report, mark);
    },

    async stub(p) {
      const { name, method, path: route, status = 200, body, headers, times } = p as { name: string; method: string; path: string; status?: number | string; body?: unknown; headers?: Record<string, string>; times?: number };
      if (!name || !method || !route) throw new SessionError("stub needs a stub name, a method and a path: session stub slack POST /hook --status 200");
      if (method.toUpperCase() === "GRPC") return grpcStub(name, route, status, body, headers, times);
      if (typeof status !== "number") throw new SessionError(`stub ${name} ${method} ${route}: --status is an HTTP status code here, got ${JSON.stringify(status)}`);
      let builder = ctx.stub(name).on(method, route);
      if (times !== undefined) builder = builder.times(times);
      builder.reply(status, body, headers);
      const reply = { status, ...(headers ? { headers } : {}), ...(body !== undefined ? { body } : {}) };
      entries.push({ step: { stub: name, on: `${method.toUpperCase()} ${route}`, reply, ...(times !== undefined ? { times } : {}) } });
      return { stub: name, routes: ctx.stub(name).describeRoutes().map((r) => redactor.text(r)) };
    },

    async make(p) {
      const { table, rows, count } = p as { table: string; rows?: Record<string, unknown> | Record<string, unknown>[]; count?: number };
      if (!table) throw new SessionError("make needs a table: session make polls '{\"title\":\"Tea?\"}'");
      if (Array.isArray(rows) && count !== undefined) throw new SessionError("make takes either a list of rows or --count with one row");
      const made = Array.isArray(rows) ? await Promise.all(rows.map((r) => ctx.db.make(table, r))) : await ctx.db.makeMany(table, count ?? 1, rows ?? {});
      const values = Object.fromEntries(Object.entries(made[0] ?? {}).map(([k, v]) => [`row.${k}`, v]));
      entries.push({ step: { make: table, ...(rows && (Array.isArray(rows) || Object.keys(rows).length) ? { rows } : {}), ...(count !== undefined ? { count } : {}) }, values });
      return { rows: made.map((r) => redactor.row(table, r)) };
    },

    async db(p) {
      if (p.sql) {
        const found = p.readOnly ? await ctx.db.readOnly(String(p.sql)).catch((e: Error) => Promise.reject(new SessionError(e.message))) : await ctx.db.query(String(p.sql), p.params ?? []);
        const note = p.readOnly ? readOnlyNote(ctx.db) : undefined;
        return { rows: found.map((r) => redactor.row(undefined, r)), ...(note ? { note: redactor.text(note) } : {}) };
      }
      if (!p.table) throw new SessionError("db needs a table or --sql: session db polls, session db --sql 'select count(*) from polls'");
      const rows = await ctx.db.rows(String(p.table), p.where ?? {}, { ...(p.limit !== undefined ? { limit: Number(p.limit) } : {}) });
      return { rows: rows.map((r) => redactor.row(String(p.table), r)) };
    },

    async reset() {
      await runtime.beforeScenario();
      entries = [];
      return { reset: true };
    },

    async save(p) {
      const name = String(p.name ?? "");
      if (!name) throw new SessionError("save needs a name: session save polls-create");
      const file = path.resolve(opts.root, p.out ?? path.join("scenarios", `${name}.scenario.yaml`));
      if (p.confine) await confined(opts.root, file);
      if (existsSync(file) && !p.force) throw new SessionError(`${path.relative(process.cwd(), file)} already exists. Pass --force to overwrite it, or another name.`);
      const calls = Object.fromEntries([...runtime.stubs].map(([n, s]) => [n, s.calls()]));
      const changes = opts.db.none ? {} : await ctx.db.changesSinceStart();
      const { yaml, summary } = buildScenario(entries, calls, changes, { name, tool: "session", file });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, yaml);
      return { file, summary, run: `npx slicetest ${path.relative(opts.root, file).replace(/\\/g, "/")}` };
    },
  };

  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  let queue: Promise<unknown> = Promise.resolve();
  const server = http.createServer(async (req, res) => {
    const reply = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${setup.token}`) return reply(401, { error: "slicetest session: wrong or missing token" });
    const chunks: Buffer[] = [];
    try {
      for await (const c of req) chunks.push(c as Buffer);
    } catch {
      // The caller gave up mid-request.
      return;
    }
    const action = (req.url ?? "/").slice(1);
    if (action === "stop") {
      reply(200, { stopping: true });
      return stop();
    }
    const run = actions[action];
    if (req.method !== "POST" || !run) return reply(404, { error: `slicetest session: unknown action "${action}"` });
    let payload: Record<string, unknown>;
    try {
      payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    } catch {
      return reply(400, { error: "slicetest session: the request body isn't JSON" });
    }
    // One at a time: a request's report covers exactly the interval it ran in.
    const result = queue.then(() => run(payload));
    queue = result.catch(() => {});
    try {
      reply(200, await result);
    } catch (e) {
      reply(e instanceof SessionError ? 400 : 500, { error: redactor.text((e as Error).message) });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await writeFile(setup.stateFile, JSON.stringify({ url, app: runtime.app.url, ...(runtime.notices.length ? { notes: runtime.notices } : {}) }));
  await stopped;
  await queue;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Refuses a file that isn't a `*.scenario.yaml` inside the project, links followed: for callers that aren't the user. */
async function confined(root: string, file: string) {
  const refuse = (why: string) => {
    throw new SessionError(`save writes only a *.scenario.yaml inside ${root}; ${file} ${why}. The CLI (npx slicetest session save --out <file>) writes anywhere.`);
  };
  if (!/\.scenario\.ya?ml$/.test(file)) refuse("isn't one");
  let existing = file;
  const rest: string[] = [];
  // The second test ends the walk at a drive that doesn't exist (Windows).
  while (!(await lstat(existing).catch(() => undefined)) && existing !== path.dirname(existing)) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  // A link that leads nowhere would be written through.
  const real = await realpath(existing).catch(() => refuse("is a broken link"));
  const inside = path.relative(await realpath(root), path.join(real, ...rest));
  if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) refuse("is outside it");
}

const REFERENCE = /\{\{\s*last\.(json(?:\.[\w-]+)*)\s*\}\}/g;

/**
 * `{{last.json.<path>}}` in a request: that value of the latest response that has it. A token the app
 * issued is used without being shown, and `save` writes it as a capture instead of its value.
 */
function references<T>(value: T, entries: Entry[]): T {
  const find = (where: string) => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if ("step" in entry) continue;
      const found = lookupJson(entry.response, where);
      if (found === undefined) continue;
      if (!entry.refs?.includes(where)) (entry.refs ??= []).push(where);
      return found;
    }
    throw new SessionError(`no earlier response has ${where}, so {{last.${where}}} can't be filled in`);
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const whole = v.match(new RegExp(`^${REFERENCE.source}$`));
      if (whole) return find(whole[1]!);
      return v.replace(REFERENCE, (_, where: string) => {
        const found = find(where);
        return typeof found === "object" ? JSON.stringify(found) : String(found);
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

function named(files: string[]) {
  return files.length > 3 ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more` : files.join(", ");
}

/** The app's source files that changed since the last look, sorted like watch mode sorts them. */
class SourceChanges {
  #times = new Map<string, number>();
  #hinted = new Set<string>();
  #ignored: (file: string) => boolean;

  constructor(
    readonly opts: ResolvedOptions,
    readonly configFiles: string[],
  ) {
    this.#ignored = gitIgnored(opts.root);
  }

  #read() {
    return sourceTimes(this.opts, [...restartInputs(this.opts, this.configFiles).migrations, ...this.configFiles]);
  }

  async start() {
    this.#times = await this.#read();
  }

  async changes() {
    const now = await this.#read();
    const changed = [...now].filter(([f, t]) => this.#times.get(f) !== t).map(([f]) => f);
    const removed = [...this.#times.keys()].filter((f) => !now.has(f));
    this.#times = now;
    const app: string[] = [];
    const restart: string[] = [];
    const isTest = (f: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
    for (const file of [...changed, ...removed]) {
      const change = classifyChange(file, this.opts, { isTest, isIgnored: this.#ignored }, this.configFiles);
      if (change?.kind === "app") app.push(path.relative(this.opts.root, file).replace(/\\/g, "/"));
      else if (change?.kind === "restart" && !this.#hinted.has(file)) {
        this.#hinted.add(file);
        restart.push(change.reason);
      }
    }
    return { app: [...new Set(app)], restart: [...new Set(restart)] };
  }
}
