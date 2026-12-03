import { activeRedactor } from "./redact.js";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { stringify } from "yaml";
import type { Changes } from "./db.js";
import type { ScenarioContext } from "./runtime.js";
import { parseForm, type RecordedCall } from "./stub.js";
import { mask } from "./trace.js";
import { requestUrl } from "./request-url.js";
import { schemaLine } from "./schema-ref.js";

/**
 * `npx slicetest record`: use the app for real (a browser, curl, a mobile
 * client) through a proxy, and get the session back as a YAML scenario: the
 * requests, the responses to expect, the stubbed services' replies and the
 * database changes. The session runs as one long scenario, so the app, the
 * database and the stubs are the same ones the tests use.
 */

/** Passed from the CLI to the session through the environment. */
export interface RecordSession {
  /** Written by the session: `{ "url": … }` once the proxy listens, `{ "done": … }` at the end. */
  stateFile: string;
  /** Created by the CLI when the user is done. */
  stopFile: string;
  out: string;
  port: number;
  stubs: string[];
}

export const SESSION_ENV = "SLICETEST_RECORD_SESSION";

export interface Exchange {
  /** Response paths (`json.data.token`) a later session request referred to. */
  refs?: string[];
  method: string;
  path: string;
  contentType?: string;
  body: string;
  status: number;
  responseType?: string;
  response: string;
  /** Sent with the request and kept in the step (`session request --header`). */
  headers?: Record<string, string>;
  /** `auth:` of the step: a token from the `auth` issuer, with these claims. */
  auth?: true | Record<string, unknown>;
}

/** A step that arranged something (`session stub`, `session make`), kept in its place among the requests. */
export interface Arranged {
  step: Record<string, unknown>;
  /** What the step produced, by capture path (`row.id`): offered as captures when a later request uses the value. */
  values?: Record<string, unknown>;
}

export type Entry = Exchange | Arranged;
const arranged = (e: Entry): e is Arranged => "step" in e;

/** Requests a browser makes on its own, not part of what the scenario is about. */
const ASSET = /\.(ico|png|jpe?g|gif|webp|avif|svg|css|js|mjs|map|woff2?|ttf|eot)(\?|$)/i;
/** Hop-by-hop headers, and the ones fetch rewrites. */
const DROP_REQUEST = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "content-length", "accept-encoding"]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]);

export async function runSession(ctx: ScenarioContext, session: RecordSession) {
  const exchanges: Exchange[] = [];
  const target = ctx.app.url;
  const proxy = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || DROP_REQUEST.has(k)) continue;
      for (const value of Array.isArray(v) ? v : [v]) headers.append(k, value);
    }
    try {
      const upstream = await fetch(requestUrl(req.url, target), {
        method: req.method,
        headers,
        body: body.length && req.method !== "GET" && req.method !== "HEAD" ? body : undefined,
        redirect: "manual",
      });
      const payload = Buffer.from(await upstream.arrayBuffer());
      const out: Record<string, string | string[]> = {};
      upstream.headers.forEach((v, k) => {
        if (!DROP_RESPONSE.has(k) && k !== "set-cookie") out[k] = v;
      });
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length) out["set-cookie"] = cookies;
      res.writeHead(upstream.status, out).end(payload);
      exchanges.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        contentType: req.headers["content-type"],
        body: body.toString("utf8"),
        status: upstream.status,
        responseType: upstream.headers.get("content-type") ?? undefined,
        response: payload.toString("utf8"),
      });
    } catch (e) {
      res.writeHead(502, { "content-type": "text/plain" }).end(`slicetest record: the app didn't answer: ${(e as Error).message}\n`);
    }
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(session.port, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  await writeFile(session.stateFile, JSON.stringify({ url, app: target }));

  while (!existsSync(session.stopFile)) await new Promise((r) => setTimeout(r, 200));
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  proxy.closeAllConnections();

  const calls = Object.fromEntries(session.stubs.map((name) => [name, ctx.stub(name).calls()]));
  const changes = await ctx.db.changes();
  const { yaml, summary } = buildScenario(exchanges, calls, changes, { name: path.basename(session.out).replace(/\.scenario\.ya?ml$/, ""), file: session.out });
  await writeFile(session.out, yaml);
  await writeFile(session.stateFile, JSON.stringify({ url, done: true, summary }));
}

export interface Summary {
  requests: number;
  skippedAssets: number;
  stubs: number;
  tables: string[];
  unanswered: string[];
  /** Typed values written into the scenario that look secret, e.g. `step 1 (POST /login): json.password`. */
  secrets?: string[];
}

/** `json.data.token` in a response body, or undefined. */
export function lookupJson(response: string, where: string) {
  let v: unknown = parse(response, "application/json");
  if (typeof v === "string") return undefined;
  for (const part of where.split(".").slice(1)) v = v && typeof v === "object" && Object.hasOwn(v, part) ? (v as Record<string, unknown>)[part] : undefined;
  return v;
}

/** The recorded session as a YAML scenario, with a comment header of what to review. */
/** `file`: where the scenario is written, which the `$schema` line is relative to. */
export function buildScenario(entries: Entry[], calls: Record<string, RecordedCall[]>, changes: Changes, { name = "recorded session", now = new Date(), tool = "record" as "record" | "session", file = path.resolve("recorded.scenario.yaml"), redactor = activeRedactor() } = {}) {
  const exchanges = entries.filter((e): e is Exchange => !arranged(e));
  const kept = entries.filter((e) => arranged(e) || !ASSET.test(e.path));
  const steps: Record<string, unknown>[] = [];
  const notes: string[] = [];

  // Stubs first: the answers the services gave, so the replay doesn't need them. A call a route of the
  // session answered is already a `stub` step of its own.
  const unanswered: string[] = [];
  let stubRoutes = 0;
  for (const [stub, list] of Object.entries(calls)) {
    const groups = new Map<string, RecordedCall[]>();
    for (const c of list) {
      if (!answered(c)) {
        unanswered.push(`${stub}: ${c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`}`);
        continue;
      }
      if (c.matched && !c.fallback) continue;
      const key = c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`;
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    for (const [on, group] of groups) {
      if (group[0]!.grpc) {
        const answers = group.map((c) => redactor.recorded(grpcAnswer(c.grpc!)));
        const same = answers.every((a) => JSON.stringify(a) === JSON.stringify(answers[0]));
        const only = answers[0]!;
        steps.push({ stub, grpc: group[0]!.grpc.method, ...(!same ? { sequence: answers } : "fail" in only && !("stream" in only) ? { fail: only.fail } : { reply: only }) });
        stubRoutes++;
        continue;
      }
      const reply = (body: unknown) => (typeof body === "string" ? redactor.body(body) : redactor.recorded(body));
      const replies = group.map((c) => ({ status: c.response!.status, ...(c.response!.body ? { body: reply(parse(c.response!.body, c.response!.headers["content-type"])) } : {}) }));
      const same = replies.every((r) => JSON.stringify(r) === JSON.stringify(replies[0]));
      steps.push({ stub, on, ...(same ? { reply: replies[0] } : { sequence: replies }) });
      stubRoutes++;
    }
  }
  if (unanswered.length) notes.push(`These calls got no answer while ${tool === "record" ? "recording" : "the session ran"} (register a route, or give the stub an upstream / autoReply): ${unanswered.join(", ")}`);

  // Values from earlier responses (and made rows) that later requests use (ids in paths, tokens in bodies) become captures.
  const captured = new Map<string, string>();
  const offerCaptures = (i: number, values: [path: string, key: string, value: unknown][]) => {
    const later = kept.slice(i + 1).map((y) => (arranged(y) ? JSON.stringify(y.step) : `${y.path}\n${y.body}\n${Object.values(y.headers ?? {}).join("\n")}`)).join("\n");
    const capture: Record<string, string> = {};
    for (const [from, key, value] of values) {
      if ((typeof value !== "string" && typeof value !== "number") || String(value).length < 3 || !later.includes(String(value))) continue;
      if (captured.has(String(value))) continue;
      let variable = key.replace(/\W/g, "_");
      while ([...captured.values()].includes(variable)) variable += "_";
      capture[variable] = from;
      captured.set(String(value), variable);
    }
    return Object.keys(capture).length ? capture : undefined;
  };
  const substitute = (text: string) => {
    for (const [value, variable] of captured) text = text.split(value).join(`{{${variable}}}`);
    return text;
  };
  const secrets: string[] = [];
  kept.forEach((x, i) => {
    const typed = (what: string, found: string[]) => secrets.push(...found.map((f) => `step ${steps.length + 1} (${what}): ${f}`));
    if (arranged(x)) {
      const step = JSON.parse(substitute(JSON.stringify(x.step))) as Record<string, unknown>;
      const capture = offerCaptures(i, Object.entries(x.values ?? {}).map(([from, value]) => [from, from.split(".").pop()!, value]));
      if (typeof step.make === "string") typed(`make ${step.make}`, [step.rows].flat().flatMap((r) => (r && typeof r === "object" ? Object.keys(redactor.row(step.make as string, r as Record<string, unknown>)).filter((k) => redactor.column(step.make as string, k) || redactor.findings({ [k]: (r as Record<string, unknown>)[k] }, "rows").length).map((k) => `rows.${k}`) : [])));
      else typed(`stub ${String(step.stub)}`, redactor.findings(step.reply, "reply"));
      steps.push(capture ? { ...step, capture } : step);
      return;
    }
    const reqPath = substitute(x.path);
    const reqBody = substitute(x.body);
    const step: Record<string, unknown> = { request: `${x.method} ${reqPath}` };
    if (x.headers && Object.keys(x.headers).length) step.headers = Object.fromEntries(Object.entries(x.headers).map(([k, v]) => [k, substitute(String(v))]));
    if (x.auth) step.auth = x.auth;
    if (x.body) {
      if (/json/i.test(x.contentType ?? "")) step.json = parse(reqBody, "application/json");
      // Nested and repeated fields survive: `form:` is encoded back the same way on replay.
      else if (/x-www-form-urlencoded/i.test(x.contentType ?? "")) step.form = parseForm(reqBody);
      else step.body = reqBody;
    }
    typed(`${x.method} ${redactor.url(reqPath)}`, [...(redactor.url(reqPath) !== reqPath ? ["query"] : []), ...redactor.findings(step.headers, "headers"), ...redactor.findings(step.json, "json"), ...redactor.findings(step.form, "form"), ...redactor.findings(step.body, "body")]);
    const expectation: Record<string, unknown> = { status: x.status };
    const json = /json/i.test(x.responseType ?? "") ? parse(x.response, "application/json") : undefined;
    if (json !== undefined && typeof json === "object") expectation.json = redactor.expectation(loosen(json));
    else if (!/html/i.test(x.responseType ?? "") && x.response && x.response.length <= 200 && redactor.body(x.response) === x.response) expectation.text = x.response;
    step.expect = expectation;

    // Capture top-level values that show up again later.
    if (json && typeof json === "object") {
      const top: [string, string, unknown][] = Array.isArray(json) ? [] : Object.entries(json as Record<string, unknown>).map(([key, value]) => [`json.${key}`, key, value]);
      // What a later request referred to ({{last.json.…}}), however deep it is.
      const referred: [string, string, unknown][] = (x.refs ?? []).map((from) => [from, from.split(".").filter((p) => !/^\d+$/.test(p)).pop()!, lookupJson(x.response, from)]);
      const capture = offerCaptures(i, [...top, ...referred]);
      if (capture) step.capture = capture;
    }
    steps.push(step);
  });

  for (const [stub, list] of Object.entries(calls)) {
    const byCall = new Map<string, number>();
    for (const c of list) if (answered(c)) byCall.set(c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`, (byCall.get(c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`) ?? 0) + 1);
    for (const [call, times] of byCall) steps.push(call.startsWith("gRPC ") ? { received: stub, grpc: call.slice(5), times } : { received: stub, call, times });
  }

  const tables = Object.keys(changes);
  const counts = Object.fromEntries(
    Object.entries(changes).map(([table, c]) => [
      table,
      Object.fromEntries(Object.entries({ inserted: c.inserted.length, updated: c.updated.length, deleted: c.deleted.length }).filter(([, n]) => n > 0)),
    ]),
  );
  steps.push({ changes: counts });

  const requests = kept.filter((e) => !arranged(e)).length;
  const skipped = exchanges.length - requests;
  if (skipped) notes.push(`${skipped} request(s) for static files (scripts, styles, images) were left out.`);
  if (requests === 0) notes.push(tool === "record" ? "No requests to the app were recorded; send them to the proxy URL printed when recording started." : "No requests were sent since the session started or was last reset.");
  if (secrets.length) notes.push(`these look secret and were written as typed, because the replay sends them (use test values): ${secrets.join("; ")}`);
  const header = [
    tool === "record"
      ? `# Recorded with \`npx slicetest record\` on ${now.toISOString().slice(0, 10)}. Review it before committing:`
      : `# Saved with \`npx slicetest session save\` on ${now.toISOString().slice(0, 10)}. Review it before committing:`,
    "# - give the scenario a name that says what it checks, and split it if it checks several things;",
    "# - the expectations are what the app answered, not what it should answer: check each one;",
    "# - dates and UUIDs in responses are matched by type only, and `changes` only counts rows;",
    "#   tighten what matters (see https://github.com/revo1290/slicetest#yaml-scenarios).",
    ...notes.map((n) => `# - ${n}`),
    schemaLine("scenario", file),
    "",
  ].join("\n");
  const yaml = header + stringify({ scenarios: [{ name, steps }] }, { lineWidth: 0 });
  const summary: Summary = { requests, skippedAssets: skipped, stubs: stubRoutes, tables, unanswered, ...(secrets.length ? { secrets } : {}) };
  return { yaml, summary };
}

/** A gRPC stub answers every call with HTTP 200: one no route matched is the UNIMPLEMENTED it sent instead. */
function answered(c: RecordedCall) {
  if (c.grpc) return c.matched && c.grpc.status !== undefined;
  return !!c.response && c.response.status !== 501;
}

/** A recorded gRPC answer as a YAML one: `message` or `stream`, and `fail` for an error status. */
function grpcAnswer(g: NonNullable<RecordedCall["grpc"]>) {
  const replies = g.replies ?? [];
  const body = g.serverStreaming || replies.length > 1 ? { stream: replies } : replies.length ? { message: replies[0] } : {};
  const fail = g.status && g.status !== "OK" ? { fail: g.statusMessage ? { status: g.status, message: g.statusMessage } : g.status } : {};
  return { ...body, ...fail } as { message?: unknown; stream?: unknown[]; fail?: unknown };
}

function parse(text: string, contentType: string | undefined): unknown {
  if (/json/i.test(contentType ?? "")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** Dates and UUIDs change from run to run: expect their type instead of their value. */
export function loosen(value: unknown): unknown {
  const walk = (v: unknown): unknown => {
    if (v === "[date]" || v === "[uuid]") return { $type: "string" };
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(mask(value));
}
