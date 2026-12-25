import type { Changes } from "../database/db.js";
import type { HttpResponse } from "../protocols/http.js";
import type { Mailbox } from "../stubs/mail.js";
import { oneBoundary, type Redactor } from "./redact.js";
import type { Stub } from "../stubs/stub.js";
import type { GrpcResponse } from "../protocols/grpc-client.js";

/**
 * Everything one scenario did at the three boundaries: the requests it made to
 * the app, the calls the app made to stubs, and the rows it changed. Meant for
 * `expect(await trace()).toMatchSnapshot()`: resets make ids deterministic,
 * and `mask` replaces the values that aren't (timestamps, UUIDs).
 */
export interface Trace {
  http: { request: string; status: number; body?: unknown }[];
  /** gRPC calls to the app (`grpc.call()`), when the config has `grpc`: the method, the reply and the status name. */
  grpc?: { call: string; status: string; message?: unknown }[];
  /** A call to a gRPC stub has `request: "gRPC package.Service/Method"`, the request message as `body` and the status name as `grpcStatus`. */
  stubs: Record<string, { request: string; body?: unknown; status?: number; grpcStatus?: string }[]>;
  db: Changes;
  /** Mail the app sent, when the `mail` option is on. */
  mail?: { from: string; to: string[]; subject: string; text: string }[];
}

export interface MaskOptions {
  /** Keys whose values are always replaced, e.g. `["token", "password_hash"]`. Matched at any depth. */
  keys?: string[];
  /** Also mask strings matching these patterns, e.g. `[/^tok_\w+$/]`. */
  patterns?: RegExp[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A copy of `value` with the parts that change from run to run replaced by
 * placeholders: dates (`Date` objects and ISO strings) by `[date]`, UUIDs by
 * `[uuid]`, and the values of `keys` / strings matching `patterns` by `[masked]`.
 */
export function mask<T>(value: T, opts: MaskOptions = {}): T {
  const keys = new Set(opts.keys ?? []);
  const walk = (v: unknown): unknown => {
    if (v instanceof Date) return "[date]";
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "string") {
      if (UUID.test(v)) return "[uuid]";
      if (ISO_DATE.test(v)) return "[date]";
      if (opts.patterns?.some((p) => ((p.lastIndex = 0), p.test(v)))) return "[masked]";
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keys.has(k) && x != null ? "[masked]" : walk(x)]));
    }
    return v;
  };
  return walk(value) as T;
}

/** The trace with secrets hidden, by the config's `redact`. */
export function redactTrace(trace: Trace, redactor: Redactor): Trace {
  const body = (b: unknown) => (typeof b === "string" ? redactor.body(b) : redactor.value(b));
  const request = (r: string) => redactor.url(r);
  return {
    http: trace.http.map((h) => ({ ...h, request: request(h.request), ...(h.body !== undefined ? { body: body(h.body) } : {}) })),
    ...(trace.grpc ? { grpc: trace.grpc.map((g) => ({ ...g, ...(g.message !== undefined ? { message: redactor.value(g.message) } : {}) })) } : {}),
    stubs: Object.fromEntries(Object.entries(trace.stubs).map(([n, calls]) => [n, calls.map((c) => ({ ...c, request: request(c.request), ...(c.body !== undefined ? { body: body(c.body) } : {}) }))])),
    db: redactor.changes(trace.db),
    ...(trace.mail ? { mail: trace.mail.map((m) => ({ ...m, subject: redactor.text(m.subject), text: redactor.text(m.text) })) } : {}),
  };
}

export function buildTrace(history: readonly HttpResponse[], stubs: Iterable<Stub>, db: Changes, mailbox?: Mailbox, grpc?: readonly GrpcResponse[]): Trace {
  const trace: Trace = {
    http: history.map((r) => {
      const url = new URL(r.url, "http://app");
      const body = r.json !== undefined ? r.json : r.text || undefined;
      return { request: `${r.method} ${url.pathname}${url.search}`, status: r.status, ...(body !== undefined ? { body } : {}) };
    }),
    stubs: {},
    db,
  };
  for (const stub of stubs) {
    const calls = stub.calls();
    if (calls.length === 0) continue;
    trace.stubs[stub.name] = calls.map((c) => {
      // A multipart body's boundary is drawn anew for every request, and a snapshot would never hold.
      const body = c.json !== undefined ? c.json : c.body ? oneBoundary(c.body) : undefined;
      if (c.grpc) return { request: `gRPC ${c.grpc.method}`, ...(body !== undefined ? { body } : {}), ...(c.grpc.status ? { grpcStatus: c.grpc.status } : {}) };
      return {
        request: `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`,
        ...(body !== undefined ? { body } : {}),
        ...(c.response ? { status: c.response.status } : {}),
      };
    });
  }
  if (grpc) {
    trace.grpc = grpc.map((r) => {
      const reply = r.messages.length > 1 ? r.messages : r.message;
      return { call: r.method, status: r.status, ...(reply !== undefined ? { message: reply } : {}) };
    });
  }
  if (mailbox) trace.mail = mailbox.messages().map((m) => ({ from: m.from, to: m.to, subject: m.subject, text: m.text }));
  return trace;
}
