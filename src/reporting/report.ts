import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { App } from "../environment/app.js";
import { normalizeSql, type Query } from "../database/query-log.js";
import type { Changes } from "../database/db.js";
import { describeGraphQL } from "../protocols/graphql.js";
import type { GrpcResponse } from "../protocols/grpc-client.js";
import type { HttpResponse } from "../protocols/http.js";
import type { Mailbox } from "../stubs/mail.js";
import type { RecordedCall, Stub } from "../stubs/stub.js";
import { describeStubCall } from "./call-format.js";
import type { Redactor } from "./redact.js";
import { processLogs, sent, timeline } from "./timeline.js";

/**
 * The HTML report (`--report <dir>`, `SLICETEST_REPORT`): what each scenario did, in the order it happened.
 * Workers write one JSON file per scenario under `<dir>/data/`; when the run ends the main process renders
 * `<dir>/index.html` from them. Everything in a record has been through the run's redactor.
 */

export type EventKind = "http" | "grpc" | "stub" | "grpc-stub" | "log" | "mail" | "sql";

export interface ReportEvent {
  kind: EventKind;
  /** Milliseconds from the start of the scenario. */
  at: number;
  duration: number;
  /** `app`, a stub's name, or the host of a redirect that led to a stub. */
  target: string;
  title: string;
  /** `201`, `NOT_FOUND`, `no route matched`. */
  outcome: string;
  ok: boolean;
  request?: { headers?: Record<string, string>; body?: string };
  response?: { headers?: Record<string, string>; body?: string };
  notes?: string[];
}

export interface ReportStep {
  title: string;
  line?: number;
  at: number;
  end: number;
  db?: Changes;
  contract?: string[];
  error?: string;
}

export interface ScenarioRecord {
  file: string;
  name: string;
  id?: string;
  tags?: string[];
  status: "passed" | "failed" | "flaky" | "skipped";
  durationMs: number;
  startedAt: string;
  events: ReportEvent[];
  activity?: ReportEvent[];
  steps?: ReportStep[];
  db: Changes;
  mail: { from: string; to: string[]; subject: string; text: string }[];
  /** The failure's message, and the output slicetest prints under it. */
  error?: string;
  diagnostics?: string;
  appOutput?: string;
}

/** What the report shows of one body: long ones are cut, and the cut says so. */
const BODY_LIMIT = 20_000;
export const clip = (text: string, limit = BODY_LIMIT) => (text.length > limit ? `${text.slice(0, limit)}\n… ${text.length - limit} more characters` : text);

export interface EventSources {
  history: readonly HttpResponse[];
  stubs: Iterable<Stub>;
  grpc?: readonly GrpcResponse[];
}

/** The scenario's calls as one list in time order; `t0` is `performance.now()` when the scenario began. */
export function buildEvents({ history, stubs, grpc = [] }: EventSources, redactor: Redactor, t0: number): ReportEvent[] {
  const headers = (h: Iterable<[string, string]> | Record<string, string | string[] | undefined>) => {
    const entries = Symbol.iterator in h ? [...(h as Iterable<[string, string]>)] : Object.entries(h as Record<string, string | string[] | undefined>).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : (v ?? "")] as [string, string]);
    return Object.fromEntries(entries.map(([k, v]) => [k, redactor.header(k) ? "[redacted]" : redactor.string(v)]));
  };
  const body = (text: string) => clip(redactor.body(text));
  const offset = (o: object) => {
    const t = timeline.get(o);
    return { at: t ? Math.max(0, Math.round(t.start - t0)) : 0, duration: t?.end !== undefined ? Math.max(0, Math.round(t.end - t.start)) : 0 };
  };
  const events: ReportEvent[] = [];

  for (const res of history) {
    const external = /^https?:/.test(res.url);
    const target = external ? new URL(res.url).host : "app";
    const url = external ? new URL(res.url).pathname + new URL(res.url).search : res.url;
    const req = sent.get(res);
    events.push({
      kind: "http",
      ...offset(res),
      target,
      title: `${res.method} ${redactor.url(url)}`,
      outcome: res.status ? String(res.status) : "no response",
      ok: res.status > 0 && res.status < 400,
      request: req ? { headers: headers(Object.entries(req.headers)), ...(req.body !== undefined ? { body: body(req.body) } : {}) } : undefined,
      response: { headers: headers(res.headers), ...(res.text ? { body: body(res.text) } : {}) },
      ...(res.status === 0 ? { notes: ["the request failed before the app answered"] } : {}),
    });
  }

  for (const res of grpc) {
    events.push({
      kind: "grpc",
      ...offset(res),
      target: "app",
      title: `gRPC ${res.method}`,
      outcome: res.status + (res.statusMessage ? ` ${redactor.text(res.statusMessage)}` : ""),
      ok: res.status === "OK",
      request: { body: clip(JSON.stringify(redactor.value(res.request), null, 2) ?? "") },
      response: { body: clip(JSON.stringify(redactor.value(res.messages.length > 1 ? res.messages : res.message), null, 2) ?? "") },
      ...(res.problems.length ? { notes: res.problems.map((p) => redactor.text(p)) } : {}),
    });
  }

  for (const stub of stubs) {
    for (const call of stub.calls()) events.push(stubEvent(stub, call, offset(call), redactor, headers, body));
  }
  // Stable for equal times: the order the calls were recorded in.
  return events.map((e, i) => ({ e, i })).sort((a, b) => a.e.at - b.e.at || a.i - b.i).map(({ e }) => e);
}

function stubEvent(stub: Stub, call: RecordedCall, time: { at: number; duration: number }, redactor: Redactor, headers: (h: Record<string, string | string[] | undefined>) => Record<string, string>, body: (t: string) => string): ReportEvent {
  const notes: string[] = [];
  if (!call.matched) {
    notes.push("no route matched");
    const explanation = stub.explain(call);
    if (explanation) notes.push(clip(redactor.text(explanation), 2_000));
  }
  if (call.fallback) notes.push("answered by the fallback");
  if (call.fault) notes.push(`chaos: ${call.fault}`);
  const g = call.grpc;
  if (g) {
    for (const p of [...(g.problems ?? []), ...(g.replyProblems ?? [])]) notes.push(redactor.text(p));
    const status = g.status ?? "no answer";
    return {
      kind: "grpc-stub",
      ...time,
      target: stub.name,
      title: `gRPC ${g.method}`,
      outcome: status + (g.statusMessage ? ` ${redactor.text(g.statusMessage)}` : ""),
      ok: g.status === "OK",
      request: { headers: headers(g.metadata), body: clip(JSON.stringify(redactor.value(g.messages.length > 1 ? g.messages : g.messages[0]), null, 2) ?? "") },
      ...(g.replies?.length ? { response: { body: clip(JSON.stringify(redactor.value(g.serverStreaming || g.replies.length > 1 ? g.replies : g.replies[0]), null, 2) ?? "") } } : {}),
      ...(notes.length ? { notes } : {}),
    };
  }
  const outcome = call.fault === "reset" ? "connection dropped" : call.response ? String(call.response.status) : call.matched ? "no answer" : "501";
  return {
    kind: "stub",
    ...time,
    target: stub.name,
    title: call.graphql ? `${call.method} ${call.path} (${redactor.text(describeGraphQL(call.graphql))})` : redactor.url(describeStubCall(call)),
    outcome,
    ok: !!call.response && call.response.status < 400 && !call.fault,
    request: { headers: headers(call.headers), ...(call.body ? { body: body(call.body) } : {}) },
    ...(call.response ? { response: { headers: headers(call.response.headers), ...(call.response.body ? { body: body(call.response.body) } : {}) } } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

export function recordMail(mailbox: Mailbox | undefined, redactor: Redactor): ScenarioRecord["mail"] {
  return (mailbox?.messages() ?? []).map((m) => ({ from: redactor.string(m.from), to: m.to.map((a) => redactor.string(a)), subject: redactor.text(m.subject), text: clip(redactor.text(m.text)) }));
}

export function buildActivity(processes: App[], mailbox: Mailbox | undefined, queries: readonly Query[], redactor: Redactor, start: number) {
  const activity: ReportEvent[] = [];
  const add = (kind: EventKind, time: number | undefined, target: string, title: string, body?: string) => {
    if (time === undefined || time < start) return;
    activity.push({
      kind, target, title: clip(redactor.text(title), 500), at: Math.round(time - start), duration: 0,
      outcome: "", ok: true,
      ...(body ? { response: { body: clip(redactor.text(body), 2_000) } } : {}),
    });
  };
  for (const proc of processes) {
    for (const log of processLogs.get(proc) ?? []) add("log", log.at, proc.label, log.text, log.text);
  }
  for (const mail of mailbox?.messages() ?? []) add("mail", timeline.get(mail)?.start, "mailbox", mail.subject, mail.text);
  const queryCounts = new Map<string, number>();
  for (const query of queries) {
    const shape = normalizeSql(query.sql);
    queryCounts.set(shape, (queryCounts.get(shape) ?? 0) + 1);
  }
  for (const query of queries) {
    const shape = normalizeSql(query.sql);
    const count = queryCounts.get(shape) ?? 0;
    add("sql", timeline.get(query)?.start, "database", count >= 3 ? `Repeated ×${count} · ${shape}` : shape, shape);
  }
  return activity.sort((a, b) => a.at - b.at).slice(-500);
}

const dataDir = (dir: string) => path.join(dir, "data");

/** One file per scenario, named by file and title, so a rerun of a scenario replaces its earlier record. */
export async function writeRecord(dir: string, record: ScenarioRecord) {
  const out = path.join(dataDir(dir), `${createHash("sha256").update(record.id ?? `${record.file}\0${record.name}`).digest("hex").slice(0, 20)}.json`);
  await mkdir(dataDir(dir), { recursive: true });
  // Renamed into place: the main process may be reading the directory while a worker finishes.
  const tmp = `${out}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(record));
  await rename(tmp, out);
}

/** Before a run: records of earlier runs would show up as scenarios of this one. */
export async function clearRecords(dir: string) {
  await rm(dataDir(dir), { recursive: true, force: true });
}

export async function readRecords(dir: string): Promise<ScenarioRecord[]> {
  const names = await readdir(dataDir(dir)).catch(() => [] as string[]);
  const records: ScenarioRecord[] = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    try {
      records.push(JSON.parse(await readFile(path.join(dataDir(dir), name), "utf8")) as ScenarioRecord);
    } catch {
      // A record cut short by a killed worker is skipped; the others are still worth reading.
    }
  }
  return records.sort((a, b) => a.file.localeCompare(b.file) || a.startedAt.localeCompare(b.startedAt) || a.name.localeCompare(b.name));
}

/** Renders `<dir>/index.html` from the records the workers wrote. Returns how many scenarios it holds. */
export interface ReportCoverage {
  covered: number;
  total: number;
  percent: number;
  table: string;
}

export async function writeReport(dir: string, version: string, now = new Date(), extras: {
  skipped?: ScenarioRecord[];
  flaky?: Set<string>;
  coverage?: ReportCoverage;
  retainOnFailure?: boolean;
  failedRun?: boolean;
} = {}): Promise<number> {
  const records = await readRecords(dir);
  for (const record of records) {
    if (record.status === "passed" && record.id && extras.flaky?.has(record.id)) record.status = "flaky";
  }
  records.push(...(extras.skipped ?? []));
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, "index.html");
  const json = path.join(dir, "trace.json");
  const failedRun = extras.failedRun || records.some((r) => r.status === "failed");
  if (extras.retainOnFailure && !failedRun) {
    await Promise.all([clearRecords(dir), rm(out, { force: true }), rm(json, { force: true })]);
    return 0;
  }
  const tmp = `${out}.${process.pid}.tmp`;
  await writeFile(tmp, renderReport(records, version, now, extras.coverage, failedRun));
  const jsonTmp = `${json}.${process.pid}.tmp`;
  await writeFile(jsonTmp, JSON.stringify({ schemaVersion: 1, version, generatedAt: now.toISOString(), failedRun, scenarios: records, openapi: extras.coverage }));
  await rename(jsonTmp, json);
  await rename(tmp, out);
  return records.length;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]!);

/** A body as readable text: JSON indented, anything else as it is. */
function pretty(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);

const KIND_LABEL: Record<EventKind, string> = { http: "HTTP", grpc: "gRPC", stub: "stub", "grpc-stub": "gRPC stub", log: "log", mail: "mail", sql: "SQL" };

function bodyBlock(title: string, part: { headers?: Record<string, string>; body?: string } | undefined) {
  if (!part) return "";
  const headers = Object.entries(part.headers ?? {});
  const lines = headers.map(([k, v]) => `${k}: ${v}`).join("\n");
  return `<div class="part"><h5>${esc(title)}</h5>${lines ? `<pre class="headers">${esc(lines)}</pre>` : ""}${part.body !== undefined ? `<pre>${esc(pretty(part.body))}</pre>` : headers.length ? "" : '<p class="muted">no body</p>'}</div>`;
}

function eventRow(e: ReportEvent, total: number) {
  const left = total > 0 ? Math.min(99, (e.at / total) * 100) : 0;
  const width = total > 0 ? Math.max(0.6, Math.min(100 - left, (e.duration / total) * 100)) : 0.6;
  const mark = e.ok ? "✓" : "✗";
  return `<details class="event ${e.ok ? "ok" : "bad"}"><summary>
<span class="kind ${e.kind}">${KIND_LABEL[e.kind]}</span><span class="target">${esc(e.target)}</span><span class="title">${esc(e.title)}</span><span class="outcome">${e.outcome ? `<span aria-hidden="true">${mark}</span> ${esc(e.outcome)}` : ""}</span><span class="time">+${ms(e.at)} · ${ms(e.duration)}</span>
<span class="bar" aria-hidden="true"><i style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></i></span></summary>
${(e.notes ?? []).map((n) => `<p class="note">${esc(n)}</p>`).join("")}<div class="parts">${bodyBlock("Request", e.request)}${bodyBlock("Response", e.response)}</div></details>`;
}

function changesBlock(db: Changes) {
  const tables = Object.entries(db).filter(([, c]) => c.inserted.length || c.updated.length || c.deleted.length);
  if (tables.length === 0) return "";
  const rows = (label: string, list: unknown[]) => (list.length ? `<h6>${label} (${list.length})</h6><pre>${esc(clip(JSON.stringify(list, null, 2), 20_000))}</pre>` : "");
  return `<section><h4>Database changes</h4>${tables
    .map(([table, c]) => `<details class="table"><summary><code>${esc(table)}</code> <span class="muted">+${c.inserted.length} ~${c.updated.length} −${c.deleted.length}</span></summary>${rows("inserted", c.inserted)}${rows(
      "updated",
      c.updated.map((u) => ({ key: u.key, changed: Object.fromEntries(u.changed.map((col) => [col, { before: u.before[col], after: u.after[col] }])) })),
    )}${rows("deleted", c.deleted)}</details>`)
    .join("")}</section>`;
}

function stepsBlock(r: ScenarioRecord, events: ReportEvent[], total: number) {
  if (!r.steps?.length) return "";
  return `<section><h4>Steps</h4>${r.steps.map((step) => {
    const location = step.line === undefined ? "" : `${r.file}:${step.line}`;
    const calls = events.filter((event) => event.at >= step.at && event.at <= step.end);
    return `<details class="table step"${step.error ? " open" : ""}><summary><code>${esc(step.title)}</code>
<span class="muted">${esc(location)} +${ms(step.at)} · ${ms(step.end - step.at)}</span></summary>
${step.error ? `<pre class="error">${esc(step.error)}</pre>` : ""}
${step.contract?.length ? `<p class="note">Contract mismatches</p><pre class="error">${esc(step.contract.join("\n"))}</pre>` : ""}
${calls.map((e) => eventRow(e, total)).join("")}${step.db ? changesBlock(step.db) : ""}</details>`;
  }).join("")}</section>`;
}

function scenarioBlock(r: ScenarioRecord, index: number) {
  const failed = r.status === "failed";
  const mark = { passed: "✓", failed: "✗", flaky: "↻", skipped: "–" }[r.status];
  const events = [...r.events, ...(r.activity ?? [])].sort((a, b) => a.at - b.at);
  const total = events.reduce((max, e) => Math.max(max, e.at + e.duration), Math.max(r.durationMs, 1));
  const tables = Object.values(r.db).filter((c) => c.inserted.length || c.updated.length || c.deleted.length).length;
  const counts = [`${r.events.length} call${r.events.length === 1 ? "" : "s"}`, ...(tables ? [`${tables} table${tables === 1 ? "" : "s"} changed`] : []), ...(r.mail.length ? [`${r.mail.length} mail`] : [])];
  return `<details class="scenario ${r.status}" id="s${index}" data-status="${r.status}" data-text="${esc(`${r.file} ${r.name} ${r.tags?.join(" ") ?? ""}`.toLowerCase())}"${failed ? " open" : ""}>
<summary><span class="status"><span aria-hidden="true">${mark}</span> ${r.status}</span><span class="name">${esc(r.name)}</span><span class="meta">${esc([...(r.tags ?? []), ...counts].join(" · "))} · ${ms(r.durationMs)}</span></summary>
<div class="body">${failed && r.error ? `<pre class="error">${esc(r.error)}</pre>` : ""}
<section><h4>Timeline</h4>${events.length ? events.map((e) => eventRow(e, total)).join("") : '<p class="muted">The scenario recorded no activity.</p>'}</section>
${stepsBlock(r, events, total)}
${changesBlock(r.db)}
${r.mail.length ? `<section><h4>Mail</h4>${r.mail.map((m) => `<details class="table"><summary>${esc(m.subject)} <span class="muted">to ${esc(m.to.join(", "))}</span></summary><pre>${esc(m.text)}</pre></details>`).join("")}</section>` : ""}
${r.appOutput ? `<section><details><summary><h4 class="inline">App output</h4></summary><pre>${esc(r.appOutput)}</pre></details></section>` : ""}
${failed && r.diagnostics ? `<section><details><summary><h4 class="inline">Failure output</h4></summary><pre>${esc(r.diagnostics)}</pre></details></section>` : ""}</div></details>`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1c2128;--muted:#656d76;--line:#d0d7de;--card:#f6f8fa;--ok:#1a7f37;--bad:#cf222e;--accent:#0969da;--bar:#8c959f}
@media(prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e;--line:#30363d;--card:#161b22;--ok:#3fb950;--bad:#f85149;--accent:#58a6ff;--bar:#6e7681}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}h1{margin:0 0 4px;font-size:22px}h4{margin:16px 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}h4.inline{display:inline;margin:0}h5{margin:8px 0 4px;font-size:12px;color:var(--muted)}h6{margin:8px 0 2px;font-size:12px}
.muted{color:var(--muted)}code,pre{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{margin:0;padding:8px 10px;background:var(--card);border:1px solid var(--line);border-radius:6px;overflow:auto;max-height:360px;white-space:pre-wrap;word-break:break-word}
pre.headers{border-bottom-left-radius:0;border-bottom-right-radius:0;margin-bottom:-1px;color:var(--muted)}pre.error{border-color:var(--bad);color:var(--bad)}
.summary{display:flex;gap:16px;flex-wrap:wrap;margin:12px 0 16px}.summary b{font-size:18px}.stat{padding:8px 14px;border:1px solid var(--line);border-radius:8px;background:var(--card)}
.toolbar{display:flex;gap:8px;margin-bottom:16px;position:sticky;top:0;padding:8px 0;background:var(--bg);z-index:1}.toolbar input{flex:1;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg)}
.toolbar button{padding:6px 12px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer}.toolbar button[aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
h2{margin:24px 0 8px;font-size:15px;font-weight:600}h2 code{color:var(--muted)}
details.scenario{border:1px solid var(--line);border-radius:8px;margin-bottom:8px;background:var(--bg)}details.scenario>summary{display:flex;gap:12px;align-items:baseline;padding:10px 14px;cursor:pointer;list-style:none}
details.scenario>summary::-webkit-details-marker{display:none}details.scenario>summary::before{content:"▸";color:var(--muted)}details.scenario[open]>summary::before{content:"▾"}
.status{font-weight:600;min-width:72px}.passed .status{color:var(--ok)}.failed .status{color:var(--bad)}.name{flex:1;font-weight:500}.meta{color:var(--muted);font-size:12px}
.body{padding:0 14px 14px;border-top:1px solid var(--line)}
details.event{border:1px solid var(--line);border-radius:6px;margin-bottom:4px;background:var(--card)}details.event>summary{display:grid;grid-template-columns:78px 120px 1fr auto auto;gap:8px;align-items:center;padding:6px 10px;cursor:pointer;position:relative}
.kind{font-size:11px;padding:1px 6px;border-radius:10px;border:1px solid var(--line);text-align:center}.kind.http,.kind.grpc{color:var(--accent)}.target{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.title{font-family:ui-monospace,monospace;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ok .outcome{color:var(--ok)}.bad .outcome{color:var(--bad)}.time{color:var(--muted);font-size:12px;white-space:nowrap}
.bar{grid-column:1/-1;display:block;height:3px;background:var(--line);border-radius:2px;position:relative}.bar i{position:absolute;top:0;bottom:0;background:var(--bar);border-radius:2px}.bad .bar i{background:var(--bad)}
.parts{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:4px 10px 10px}.note{margin:4px 10px;color:var(--bad);font-size:12px}details.table{margin:4px 0}details.table>summary{cursor:pointer;padding:2px 0}.step{border-bottom:1px solid var(--line);padding:4px 0 8px}.step>summary span{margin-left:8px}
@media(max-width:700px){details.event>summary{grid-template-columns:1fr auto}.kind,.target{display:none}.parts{grid-template-columns:1fr}.toolbar{flex-wrap:wrap}.toolbar input{flex-basis:100%}}
.empty{padding:24px;text-align:center;color:var(--muted)}[hidden]{display:none!important}
`;

const SCRIPT = `
const q=document.getElementById("q"),buttons=[...document.querySelectorAll("[data-filter]")];let mode="all";
function apply(){const t=q.value.trim().toLowerCase();let shown=0;
for(const s of document.querySelectorAll("details.scenario")){const ok=(mode==="all"||s.dataset.status===mode)&&(!t||s.dataset.text.includes(t));s.hidden=!ok;if(ok)shown++}
for(const g of document.querySelectorAll("section.file"))g.hidden=!g.querySelector("details.scenario:not([hidden])");
document.getElementById("none").hidden=shown>0}
q.addEventListener("input",apply);
for(const b of buttons)b.addEventListener("click",()=>{mode=b.dataset.filter;for(const o of buttons)o.setAttribute("aria-pressed",String(o===b));apply()});
`;

/** The page: a summary, a filter, and every scenario with its timeline. Works without JavaScript, which only adds the filter. */
export function renderReport(records: readonly ScenarioRecord[], version: string, now: Date, coverage?: ReportCoverage, failedRun = false): string {
  const failed = records.filter((r) => r.status === "failed").length;
  const passed = records.filter((r) => r.status === "passed").length;
  const flaky = records.filter((r) => r.status === "flaky").length;
  const skipped = records.filter((r) => r.status === "skipped").length;
  const total = records.reduce((n, r) => n + r.durationMs, 0);
  const files = new Map<string, ScenarioRecord[]>();
  for (const r of records) files.set(r.file, [...(files.get(r.file) ?? []), r]);
  let index = 0;
  const sections = [...files]
    .map(([file, list]) => `<section class="file"><h2><code>${esc(file)}</code></h2>${list.map((r) => scenarioBlock(r, index++)).join("\n")}</section>`)
    .join("\n");
  const hash = createHash("sha256").update(SCRIPT).digest("base64");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'">
<title>slicetest report: ${failed ? `${failed} failed` : failedRun ? "run failed" : "all passed"}</title><style>${STYLE}</style></head>
<body><main>
<h1>slicetest report</h1>
<p class="muted">Generated ${esc(now.toISOString())} by slicetest ${esc(version)}. Secrets are hidden by the run's <code>redact</code> settings.</p>
${failedRun && !failed ? '<p class="note" role="status">The run failed outside the scenarios. See the CLI output for details.</p>' : ""}
<div class="summary"><div class="stat"><b>${records.length}</b><br>scenarios</div><div class="stat"><b style="color:var(--ok)">${passed}</b><br>passed</div><div class="stat"><b${failed ? ' style="color:var(--bad)"' : ""}>${failed}</b><br>failed</div><div class="stat"><b>${flaky}</b><br>flaky</div><div class="stat"><b>${skipped}</b><br>skipped</div><div class="stat"><b>${ms(total)}</b><br>in scenarios</div></div>
<div class="toolbar"><input id="q" type="search" placeholder="Filter by scenario, file or tag" aria-label="Filter scenarios"><button data-filter="all" aria-pressed="true">All</button><button data-filter="failed" aria-pressed="false">Failed</button><button data-filter="passed" aria-pressed="false">Passed</button><button data-filter="flaky" aria-pressed="false">Flaky</button><button data-filter="skipped" aria-pressed="false">Skipped</button></div>
${coverage ? `<section><h2>OpenAPI coverage · ${coverage.covered}/${coverage.total} (${coverage.percent}%)</h2><pre>${esc(coverage.table)}</pre></section>` : ""}
${records.length ? sections : '<p class="empty">No scenario has run.</p>'}
<p id="none" class="empty" hidden>No scenario matches.</p>
</main><script>${SCRIPT}</script></body></html>
`;
}
