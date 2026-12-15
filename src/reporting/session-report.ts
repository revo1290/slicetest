import { formatChanges, type Changes } from "../database/db.js";
import type { Redactor } from "./redact.js";
import { summarizeHosts } from "../network/host-routing.js";
import { collapseRepeats } from "./call-format.js";

/**
 * What one `slicetest session request` did: the response and, for the time it took, the same parts
 * the failure output shows for a whole scenario. A record of what happened, not a verdict.
 */
export interface RequestReport {
  request: { method: string; path: string };
  response?: {
    status: number;
    durationMs: number;
    /** `content-type`, `location` and the names of cookies set; the rest is left out. */
    headers: Record<string, string>;
    text: string;
    json?: unknown;
  };
  /** A gRPC call to the app (`request` with method `gRPC`): its status and reply, instead of `response`. */
  grpc?: { status: string; statusMessage?: string; messages: unknown[]; metadata: Record<string, string>; durationMs: number };
  /** The request didn't get an answer (connection refused, timeout), or the app couldn't be rebuilt. */
  error?: string;
  /** What the session did before the request (restarts) or noticed (a change that needs a new session). */
  notes: string[];
  changes: Changes;
  stubCalls: StubCallReport[];
  /** Stub replies that threw; the app got an error response instead. */
  stubErrors: string[];
  /** Responses and stub traffic that don't match their OpenAPI spec or .proto files. */
  contract: string[];
  /** The heading `contract` is printed under: "OpenAPI mismatches", ".proto mismatches" or both. */
  contractLabel?: string;
  /** With `db.queries`: the statements the app ran, most frequent shapes first. */
  sql?: { count: number; shapes: { sql: string; count: number }[] };
  mail: { from: string; to: string[]; subject: string }[];
  /** Hosts the app reached for real because no stub intercepts them. */
  unstubbedHosts: string[];
  /** Hosts `offline` refused. */
  blockedHosts: string[];
  /** Processes that exited during the request. */
  exits: string[];
  /** `app.idle` didn't answer 2xx in time, so later effects may be missing. */
  busy?: string;
  output: { app: string; services: Record<string, string> };
}

export interface StubCallReport {
  stub: string;
  /** `gRPC` for a call to a gRPC stub; `path` is then `package.Service/Method`. */
  method: string;
  path: string;
  query?: string;
  /** Undefined when the call got no answer (a dropped connection), or for a gRPC call. */
  status?: number;
  /** The status a gRPC stub answered with: `OK`, `UNAVAILABLE`, … */
  grpcStatus?: string;
  /** The message sent with an error status. */
  grpcMessage?: string;
  matched: boolean;
  /** Answered by a recording or the provider's spec, not a route of the session. */
  fallback?: boolean;
  fault?: string;
  /** For a call no route answered: the closest route and the first difference. */
  explain?: string;
  /** The JSON or text the app sent, shortened. */
  body?: string;
}

/** The report with secrets hidden, before it leaves the session: as text, JSON or an MCP result. */
export function redactReport(r: RequestReport, redactor: Redactor): RequestReport {
  const text = (s: string) => redactor.text(s);
  return {
    ...r,
    request: { ...r.request, path: redactor.url(r.request.path) },
    ...(r.response
      ? { response: { ...r.response, headers: redactor.headers(r.response.headers), text: redactor.body(r.response.text), ...(r.response.json !== undefined ? { json: redactor.value(r.response.json) } : {}) } }
      : {}),
    ...(r.grpc
      ? { grpc: { ...r.grpc, messages: redactor.value(r.grpc.messages), metadata: redactor.headers(r.grpc.metadata), ...(r.grpc.statusMessage ? { statusMessage: text(r.grpc.statusMessage) } : {}) } }
      : {}),
    ...(r.error ? { error: text(r.error) } : {}),
    ...(r.busy ? { busy: text(r.busy) } : {}),
    notes: r.notes.map(text),
    changes: redactor.changes(r.changes),
    // Their bodies were hidden before they were shortened (`Runtime.since`).
    stubCalls: r.stubCalls.map((c) => ({
      ...c,
      path: redactor.url(c.path),
      ...(c.query ? { query: redactor.url(`?${c.query}`).slice(1) } : {}),
      ...(c.explain ? { explain: text(c.explain) } : {}),
      ...(c.grpcMessage ? { grpcMessage: text(c.grpcMessage) } : {}),
    })),
    stubErrors: r.stubErrors.map(text),
    contract: r.contract.map(text),
    ...(r.sql ? { sql: { ...r.sql, shapes: r.sql.shapes.map((s) => ({ ...s, sql: text(s.sql) })) } } : {}),
    mail: r.mail.map((m) => ({ ...m, subject: text(m.subject) })),
    output: { app: text(r.output.app), services: Object.fromEntries(Object.entries(r.output.services).map(([n, s]) => [n, text(s)])) },
  };
}

const MAX_BODY = 2000;

/** The report as the CLI prints it: short, in the order an agent reads it. */
export function formatReport(r: RequestReport) {
  const out: string[] = [];
  const head = `${r.request.method} ${r.request.path}`;
  if (r.response) {
    const extra = Object.entries(r.response.headers).map(([k, v]) => `${k}: ${v}`);
    const body = r.response.json !== undefined ? JSON.stringify(r.response.json) : r.response.text.replace(/\s+$/, "");
    out.push(`${head} → ${r.response.status} (${r.response.durationMs}ms)${body && body.length <= 100 && !body.includes("\n") ? `  ${body}` : ""}`);
    for (const h of extra) out.push(`  ${h}`);
    if (body && (body.length > 100 || body.includes("\n"))) out.push(indent(body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}… (${body.length} characters)` : body));
  } else if (r.grpc) {
    const reply = JSON.stringify(r.grpc.messages.length === 1 ? r.grpc.messages[0] : r.grpc.messages);
    const short = r.grpc.messages.length > 0 && reply.length <= 100;
    out.push(`${head} → ${r.grpc.status}${r.grpc.statusMessage ? ` ${JSON.stringify(r.grpc.statusMessage)}` : ""} (${r.grpc.durationMs}ms)${short ? `  ${reply}` : ""}`);
    if (r.grpc.messages.length > 0 && !short) out.push(indent(reply.length > MAX_BODY ? `${reply.slice(0, MAX_BODY)}… (${reply.length} characters)` : reply));
  } else out.push(`${head} → no response`);
  if (r.error) out.push(indent(r.error));
  if (r.notes.length) out.push("", ...r.notes.map((n) => `note: ${n}`));
  if (r.exits.length) out.push("", ...r.exits);

  const changes = formatChanges(r.changes, 10);
  out.push("", changes ? `database changes:\n${changes}` : "database changes: (none)");

  if (r.stubCalls.length) {
    out.push("", "stub calls:");
    const calls = r.stubCalls.map((c) => {
      const status = c.grpcStatus ? `${c.grpcStatus}${c.grpcMessage ? `: ${c.grpcMessage}` : ""}` : c.status === undefined ? (c.fault ?? "no answer") : String(c.status);
      const why = !c.matched ? " (no route matched)" : c.fallback ? " (answered by the fallback)" : c.fault ? ` (chaos: ${c.fault})` : "";
      const lines = [`  ${c.stub}: ${c.method} ${c.path}${c.query ? `?${c.query}` : ""} → ${status}${why}`];
      if (c.method === "gRPC" && c.body) lines.push(`    ${c.body}`);
      if (c.explain) lines.push(`    ${c.explain}`);
      return lines.join("\n");
    });
    out.push(...collapseRepeats(calls));
  } else out.push("", "stub calls: (none)");
  if (r.stubErrors.length) out.push("", "stub replies that threw:", ...r.stubErrors);
  if (r.contract.length) out.push("", `${r.contractLabel ?? "OpenAPI mismatches"}:`, ...r.contract.map((c) => `  ${c}`));
  if (r.sql) {
    out.push("", r.sql.count ? `SQL (${r.sql.count} statements, most frequent first):` : "SQL: (none)");
    for (const s of r.sql.shapes) out.push(`  ${s.count > 1 ? `×${s.count} ` : ""}${s.sql.length > 160 ? `${s.sql.slice(0, 157)}...` : s.sql}`);
  }
  if (r.mail.length) out.push("", "mail sent:", ...r.mail.map((m) => `  ${m.from} → ${m.to.join(", ")}: ${m.subject}`));
  if (r.unstubbedHosts.length) out.push("", "calls to hosts no stub intercepts (sent to the real host):", ...summarizeHosts(r.unstubbedHosts).map((h) => `  ${h}`));
  if (r.blockedHosts.length) out.push("", "calls refused by `offline` (no stub answers these hosts):", ...summarizeHosts(r.blockedHosts).map((h) => `  ${h}`));
  if (r.busy) out.push("", r.busy);
  out.push("", r.output.app ? `app output:\n${indent(r.output.app)}` : "app output: (none)");
  for (const [name, text] of Object.entries(r.output.services)) out.push(text ? `service ${name} output:\n${indent(text)}` : `service ${name} output: (none)`);
  return `${out.join("\n")}\n`;
}

function indent(text: string) {
  return text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
}
