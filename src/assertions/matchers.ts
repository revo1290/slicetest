import { expect } from "vitest";
import { Db, type Where } from "../database/db.js";
import { setCookies, type HttpResponse, type SetCookie } from "../protocols/http.js";
import { describeGraphQL } from "../protocols/graphql.js";
import { activeRedactor } from "../reporting/redact.js";
import { schemaProblems } from "./schema.js";
import { subset, type MatchOptions } from "../stubs/match.js";
import { Stub, type GrpcMatchOptions, type RecordedCall } from "../stubs/stub.js";
import type { GrpcResponse } from "../protocols/grpc-client.js";
import { statusCode, statusName, type GrpcStatus } from "../protocols/grpc.js";
import { timeline } from "../reporting/timeline.js";

/** One expected call for `toHaveReceivedInOrder`: `[stub, method, path, match?]`, or `[stub, "package.Service/Method", match?]` on a gRPC stub. */
export type OrderedCall = [stub: string, method: string, path: string | RegExp, match?: MatchOptions] | [stub: string, grpcMethod: string, match?: GrpcMatchOptions];

interface SlicetestMatchers<R = unknown> {
  /** The stub received at least one call matching `method path` (and `match`, if given). */
  toHaveReceived(method: string, path: string | RegExp, match?: MatchOptions): R;
  /** A gRPC stub received a call of `package.Service/Method` (with `json` as a subset of the message, and `metadata`, if given). */
  toHaveReceived(grpcMethod: string, match?: GrpcMatchOptions): R;
  /** The stub received exactly `n` calls matching `method path`. */
  toHaveReceivedTimes(n: number, method?: string, path?: string | RegExp, match?: MatchOptions): R;
  /** A gRPC stub received exactly `n` calls of `package.Service/Method`. */
  toHaveReceivedTimes(n: number, grpcMethod: string, match?: GrpcMatchOptions): R;
  /**
   * A gRPC response from `grpc.call()` has this status (`"OK"`, `"NOT_FOUND"`, or its code); the failure
   * message shows the status message and the reply.
   */
  toHaveGrpcStatus(status: GrpcStatus): R;
  /**
   * On the scenario's `stub` accessor: the calls happened in this order, across stubs (other calls
   * may come in between): `expect(stub).toHaveReceivedInOrder([["stripe", "POST", "/v1/charges"], ["mail", "POST", "/send"]])`.
   */
  toHaveReceivedInOrder(calls: OrderedCall[]): R;
  /** The stub received a GraphQL request for `operation` (with `variables` as a subset, if given). */
  toHaveReceivedGraphQL(operation: string | RegExp, variables?: unknown): R;
  /** A GraphQL response without `errors`, whose `data` contains `expected` (if given). The failure message shows the errors. */
  toHaveGraphQLData(expected?: unknown): R;
  /**
   * The value (a response's JSON, for a response) matches a JSON Schema: an object, or a file
   * relative to the working directory with an optional pointer, `openapi.yaml#/components/schemas/Poll`.
   */
  toMatchSchema(schema: object | string): R;
  /** The response has this status, a status of this class (`"2xx"`) or one of a list (`[200, 204]`); the failure message shows the response body. */
  toHaveStatus(status: number | `${1 | 2 | 3 | 4 | 5}xx` | (number | `${1 | 2 | 3 | 4 | 5}xx`)[]): R;
  /**
   * The response sets cookie `name`, with these attributes as a subset (`value`, `httpOnly`,
   * `secure`, `sameSite`, `path`, `domain`, `maxAge`, `expires`, `partitioned`):
   * `expect(res).toSetCookie("sid", { httpOnly: true, secure: true, sameSite: "Lax" })`.
   */
  toSetCookie(name: string, attributes?: Record<string, unknown>): R;
  /** The response arrived within `ms` milliseconds (measured from sending the request to reading the whole body). */
  toRespondWithin(ms: number): R;
  /** An array of responses has exactly these status counts, e.g. `{ 201: 1, 409: 9 }`; classes count the rest: `{ 201: 1, "4xx": 9 }`. */
  toHaveStatuses(counts: Partial<Record<number | `${1 | 2 | 3 | 4 | 5}xx`, number>>): R;
  /** Async: the table has at least one row matching `where` (`count` for an exact number). */
  toHaveRow(table: string, where?: Where, count?: number): Promise<void>;
}

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> extends SlicetestMatchers<R> {}
}

const MAX_SHOWN = 5;

function describeCalls(calls: RecordedCall[]) {
  if (calls.length === 0) return "  (no calls)";
  // Hidden before any cut: half a value wouldn't be recognised.
  const shown = calls.slice(-MAX_SHOWN).map((call) => {
    const c = { ...call, body: activeRedactor().body(call.body) };
    if (c.grpc) return `  ${c.grpc.method}${c.body ? `  ${c.body.length > 200 ? `${c.body.slice(0, 200)}…` : c.body}` : ""}`;
    const q = c.query.size ? `?${c.query}` : "";
    if (c.graphql) return `  ${describeGraphQL(c.graphql)} (${c.method} ${c.path})  variables ${JSON.stringify(c.graphql.variables)}`;
    const body = c.body ? `  ${c.body.length > 200 ? `${c.body.slice(0, 200)}…` : c.body}` : "";
    return `  ${c.method} ${c.path}${q}${body}`;
  });
  const more = calls.length > MAX_SHOWN ? [`  …and ${calls.length - MAX_SHOWN} earlier`] : [];
  return [...more, ...shown].join("\n");
}

function assertStub(received: unknown): asserts received is Stub {
  if (!(received instanceof Stub)) throw new TypeError("slicetest: expected a stub, e.g. expect(stub(\"slack\"))");
}

/** A status code, a class (`"2xx"`), or a list of either: `[200, 204]`, `["2xx", 304]`. */
export type ExpectedStatus = number | string | (number | string)[];

export function statusMatches(expected: ExpectedStatus, actual: number): boolean {
  if (Array.isArray(expected)) {
    if (expected.length === 0) throw new TypeError("slicetest: toHaveStatus needs at least one status in the list");
    return expected.some((e) => statusMatches(e, actual));
  }
  if (typeof expected === "number") return expected === actual;
  const s = String(expected).trim().toLowerCase();
  if (/^\d{3}$/.test(s)) return Number(s) === actual;
  if (/^[1-5]xx$/.test(s)) return Math.floor(actual / 100) === Number(s[0]);
  throw new TypeError(`slicetest: a status is a code (201), a class ("2xx") or a list of them, got ${JSON.stringify(expected)}`);
}

function describeStatus(expected: ExpectedStatus): string {
  return Array.isArray(expected) ? `one of ${expected.join(", ")}` : String(expected);
}

/** Responses counted under their code when `keys` lists it, else under their class (`4xx`) when that is listed. */
export function statusCounts(responses: HttpResponse[], keys: string[] = []) {
  const out: Record<string, number> = {};
  for (const r of responses) {
    const code = String(r.status);
    const key = keys.includes(code) ? code : keys.includes(`${code[0]}xx`) ? `${code[0]}xx` : code;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function fmtCounts(c: Record<string, number>) {
  // In status order, a class before its codes; object order would put every code before every class.
  const rank = (k: string) => (/xx$/.test(k) ? Number(k[0]) * 100 - 0.5 : Number(k));
  return `{ ${Object.entries(c).sort(([a], [b]) => rank(a) - rank(b)).map(([k, n]) => `${k}: ${n}`).join(", ")} }`;
}

/** One example response per status, which is usually what explains the odd one out. */
function describeResponses(responses: HttpResponse[]) {
  const seen = new Map<number, HttpResponse>();
  for (const r of responses) if (!seen.has(r.status)) seen.set(r.status, r);
  return [...seen.values()]
    .map((r) => `  ${r.status || "failed"}: ${r.method} ${r.url}  ${(r.text.length > 200 ? `${r.text.slice(0, 200)}…` : r.text).replace(/\s+/g, " ") || "(empty)"}`)
    .join("\n");
}

/** `toHaveReceived(method, path, match)` or, on a gRPC stub, `toHaveReceived("pkg.Service/Method", match)`. */
function grpcArgs(stub: Stub, method: string | undefined, path: unknown, match: unknown) {
  if (!stub.proto || method === undefined || (path !== undefined && (typeof path === "string" || path instanceof RegExp))) return undefined;
  if (match !== undefined) throw new TypeError(`slicetest: on gRPC stub "${stub.name}", write toHaveReceived("package.Service/Method", { json, metadata })`);
  const m = method.replace(/^\//, "");
  stub.proto.require(m, `expect(stub("${stub.name}"))`);
  return { method: m, match: (path ?? {}) as GrpcMatchOptions };
}

expect.extend({
  toHaveReceived(received: unknown, method: string, path?: string | RegExp | GrpcMatchOptions, match?: MatchOptions) {
    assertStub(received);
    const g = grpcArgs(received, method, path, match);
    const pass = (g ? received.calls(g.method, g.match) : received.calls(method, path as string | RegExp, match)).length > 0;
    const cond = g ? (Object.keys(g.match).length ? ` with ${this.utils.stringify(g.match)}` : "") : match && Object.keys(match).length ? ` with ${this.utils.stringify(match)}` : "";
    return {
      pass,
      message: () =>
        `expected stub "${received.name}" ${pass ? "not " : ""}to have received ${g ? g.method : `${method} ${path}`}${cond}\n` +
        `Calls received:\n${describeCalls(received.calls())}`,
    };
  },

  toHaveReceivedTimes(received: unknown, n: number, method?: string, path?: string | RegExp | GrpcMatchOptions, match?: MatchOptions) {
    assertStub(received);
    const g = grpcArgs(received, method, path, match);
    const actual = (g ? received.calls(g.method, g.match) : received.calls(method, path as string | RegExp | undefined, match)).length;
    const what = g ? g.method : method ? `${method} ${path ?? "*"}` : "calls";
    return {
      pass: actual === n,
      message: () =>
        `expected stub "${received.name}" to have received ${what} ${this.isNot ? "not " : ""}${n} time(s), got ${actual}\n` +
        `Calls received:\n${describeCalls(received.calls())}`,
      actual,
      expected: n,
    };
  },

  toHaveReceivedInOrder(received: unknown, expected: OrderedCall[]) {
    if (typeof received !== "function") throw new TypeError("slicetest: toHaveReceivedInOrder takes the scenario's stub accessor: expect(stub).toHaveReceivedInOrder([...])");
    const stubOf = received as (name: string) => Stub;
    const startOf = (c: RecordedCall) => timeline.get(c)?.start ?? 0;
    let after = -Infinity;
    let failedAt = -1;
    const callsOf = (entry: OrderedCall) => {
      const [name, method, path, match] = entry as [string, string, string | RegExp | GrpcMatchOptions | undefined, MatchOptions | undefined];
      const stub = stubOf(name);
      const g = grpcArgs(stub, method, path, match);
      return g ? stub.calls(g.method, g.match) : stub.calls(method, path as string | RegExp, match);
    };
    for (const [i, entry] of expected.entries()) {
      const next = callsOf(entry)
        .map(startOf)
        .filter((t) => t > after)
        .sort((a, b) => a - b)[0];
      if (next === undefined) {
        failedAt = i;
        break;
      }
      after = next;
    }
    const names = [...new Set(expected.map(([n]) => n))];
    const all = names
      .flatMap((n) => stubOf(n).calls().map((c) => ({ n, c })))
      .sort((a, b) => startOf(a.c) - startOf(b.c))
      .map(({ n, c }) => `  ${n}: ${c.grpc ? c.grpc.method : c.graphql ? describeGraphQL(c.graphql) : `${c.method} ${c.path}`}`);
    const label = (entry: OrderedCall) => {
      const [n, m, p, match] = entry as [string, string, unknown, unknown];
      const json = (v: unknown) => JSON.stringify(v, (_, x) => (x instanceof RegExp ? String(x) : x));
      if (p !== undefined && typeof p !== "string" && !(p instanceof RegExp)) return `${n}: ${m}${Object.keys(p as object).length ? ` with ${json(p)}` : ""}`;
      if (p === undefined) return `${n}: ${m}`;
      return `${n}: ${m} ${p}${match && Object.keys(match as object).length ? ` with ${json(match)}` : ""}`;
    };
    return {
      pass: failedAt === -1,
      message: () =>
        failedAt === -1
          ? `expected the stubs not to receive, in this order:\n${expected.map((e) => `  ${label(e)}`).join("\n")}`
          : `expected the stubs to receive, in this order:\n${expected.map((e, i) => `  ${i === failedAt ? "✗" : i < failedAt ? "✓" : " "} ${label(e)}`).join("\n")}\n` +
            `${failedAt === 0 ? "the first call never came" : `no matching call came after #${failedAt}`}. Calls received, in order:\n${all.join("\n") || "  (no calls)"}`,
    };
  },

  toHaveReceivedGraphQL(received: unknown, operation: string | RegExp, variables?: unknown) {
    assertStub(received);
    const pass = received.calls("*", undefined, { graphql: { operation, variables } }).length > 0;
    const cond = variables === undefined ? "" : ` with variables ${this.utils.stringify(variables)}`;
    return {
      pass,
      message: () =>
        `expected stub "${received.name}" ${pass ? "not " : ""}to have received GraphQL ${operation}${cond}\n` +
        `Calls received:\n${describeCalls(received.calls())}`,
    };
  },

  toHaveGraphQLData(received: HttpResponse, expected?: unknown) {
    const body = received?.json;
    const errors = body && typeof body === "object" ? body.errors : undefined;
    const isGraphQL = body && typeof body === "object" && ("data" in body || "errors" in body);
    const hasErrors = Array.isArray(errors) && errors.length > 0;
    const pass = received?.status === 200 && isGraphQL && !hasErrors && (expected === undefined || subset(expected, body.data));
    return {
      pass,
      message: () => {
        const head = `expected ${received.method} ${received.url} ${this.isNot ? "not " : ""}to answer GraphQL data${expected === undefined ? "" : ` containing ${this.utils.stringify(expected)}`}`;
        if (!isGraphQL) return `${head}, got status ${received.status} without data or errors:\n  ${received.text.slice(0, 1000) || "(empty)"}`;
        if (hasErrors) return `${head}, got errors:\n${(errors as { message?: string; path?: unknown[] }[]).map((e) => `  ${e.message}${e.path ? ` (at ${e.path.join(".")})` : ""}`).join("\n")}`;
        return `${head}, got status ${received.status} and data:\n  ${JSON.stringify(body.data)}`;
      },
      actual: body?.data,
      expected,
    };
  },

  toMatchSchema(received: unknown, schema: object | string) {
    const isResponse = !!received && typeof received === "object" && "status" in received && (received as HttpResponse).headers instanceof Headers;
    const value = isResponse ? (received as HttpResponse).json : received;
    const problems = schemaProblems(schema, value);
    const what = isResponse ? `${(received as HttpResponse).method} ${(received as HttpResponse).url}'s JSON` : "the value";
    return {
      pass: problems.length === 0,
      message: () =>
        problems.length
          ? `expected ${what} to match ${typeof schema === "string" ? schema : "the schema"}:\n${problems.map((p) => `  ${p}`).join("\n")}\nValue:\n  ${JSON.stringify(value)?.slice(0, 1000)}`
          : `expected ${what} not to match ${typeof schema === "string" ? schema : "the schema"}`,
    };
  },

  toHaveStatus(received: HttpResponse, status: ExpectedStatus) {
    if (!received || typeof received !== "object" || typeof received.status !== "number") {
      throw new TypeError(`slicetest: toHaveStatus expects a response from http, got ${this.utils.stringify(received)}`);
    }
    const pass = statusMatches(status, received.status);
    return {
      pass,
      message: () => {
        const text = activeRedactor().body(received.text);
        const body = text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
        return (
          `expected ${received.method} ${received.url} ${this.isNot ? "not " : ""}to respond ${describeStatus(status)}, got ${received.status}\n` +
          `Response body:\n  ${body || "(empty)"}`
        );
      },
      actual: received?.status,
      expected: status,
    };
  },

  toHaveGrpcStatus(received: GrpcResponse, status: GrpcStatus) {
    if (!received || typeof received !== "object" || typeof received.code !== "number" || typeof received.method !== "string") {
      throw new TypeError(`slicetest: toHaveGrpcStatus expects a response from grpc.call(), got ${this.utils.stringify(received)}`);
    }
    const want = statusCode(status, "toHaveGrpcStatus");
    const pass = received.code === want;
    return {
      pass,
      message: () => {
        const reply = received.messages.length ? JSON.stringify(received.messages.length === 1 ? received.messages[0] : received.messages) : "(no message)";
        return (
          `expected ${received.method} ${this.isNot ? "not " : ""}to answer ${statusName(want)}, got ${received.status}${received.statusMessage ? `: ${received.statusMessage}` : ""}\n` +
          `Reply:\n  ${reply.length > 1000 ? `${reply.slice(0, 1000)}…` : reply}`
        );
      },
      actual: received.status,
      expected: statusName(want),
    };
  },

  toSetCookie(received: HttpResponse, name: string, attributes: Record<string, unknown> = {}) {
    if (!received || typeof received !== "object" || !(received.headers instanceof Headers)) {
      throw new TypeError(`slicetest: toSetCookie expects a response from http, got ${this.utils.stringify(received)}`);
    }
    const cookies = setCookies(received);
    const cookie = Object.hasOwn(cookies, name) ? cookies[name] : undefined;
    // SameSite values are case-insensitive: "Lax" and "lax" are the same attribute. A matcher sees the value as sent.
    const plain = typeof attributes.sameSite === "string";
    const want = plain ? { ...attributes, sameSite: (attributes.sameSite as string).toLowerCase() } : attributes;
    const pass = !!cookie && subset(want, plain ? { ...cookie, sameSite: cookie.sameSite?.toLowerCase() } : cookie);
    const describe = (c: SetCookie): string => `${c.name}=${c.value.length > 40 ? `${c.value.slice(0, 40)}…` : c.value} ${JSON.stringify(Object.fromEntries(Object.entries(c as unknown as Record<string, unknown>).filter(([k, v]) => k !== "name" && k !== "value" && v !== undefined && v !== false)))}`;
    return {
      pass,
      message: () => {
        const head = `expected ${received.method} ${received.url} ${this.isNot ? "not " : ""}to set cookie ${name}${Object.keys(attributes).length ? ` with ${this.utils.stringify(attributes, 10, { min: true })}` : ""}`;
        const all = Object.values(cookies);
        return `${head}\n${all.length ? `Cookies it set:\n${all.map((c) => `  ${describe(c)}`).join("\n")}` : "It set no cookies."}`;
      },
    };
  },

  toRespondWithin(received: HttpResponse, ms: number) {
    if (!received || typeof received !== "object" || typeof received.durationMs !== "number") {
      throw new TypeError(`slicetest: toRespondWithin expects a response from http, got ${this.utils.stringify(received)}`);
    }
    if (!(typeof ms === "number" && ms > 0)) throw new TypeError(`slicetest: toRespondWithin needs a positive number of milliseconds, got ${this.utils.stringify(ms)}`);
    return {
      pass: received.durationMs <= ms,
      message: () => `expected ${received.method} ${received.url} ${this.isNot ? "not " : ""}to respond within ${ms}ms, it took ${received.durationMs}ms`,
      actual: received.durationMs,
      expected: ms,
    };
  },

  toHaveStatuses(received: HttpResponse[], counts: Partial<Record<number | string, number>>) {
    if (!Array.isArray(received)) throw new TypeError("slicetest: toHaveStatuses expects an array of responses, e.g. from http.concurrently()");
    const keys = Object.keys(counts).map((k) => {
      const key = k.trim().toLowerCase();
      if (!/^\d{3}$|^[1-5]xx$/.test(key)) throw new TypeError(`slicetest: a status is a code (201) or a class ("2xx"), got ${JSON.stringify(k)}`);
      return key;
    });
    const actual = statusCounts(received, keys);
    const expected = Object.fromEntries(Object.entries(counts).filter((entry): entry is [string, number] => (entry[1] ?? 0) > 0).map(([k, n]) => [k.trim().toLowerCase(), n]));
    const pass = this.equals(actual, expected);
    return {
      pass,
      message: () =>
        `expected ${received.length} responses ${this.isNot ? "not " : ""}to have statuses ${fmtCounts(expected)}, got ${fmtCounts(actual)}\n` +
        describeResponses(received),
      actual,
      expected,
    };
  },

  async toHaveRow(received: unknown, table: string, where: Where = {}, count?: number) {
    if (!(received instanceof Db)) throw new TypeError("slicetest: expected the db handle, e.g. expect(db)");
    const n = await received.count(table, where);
    const pass = count === undefined ? n > 0 : n === count;
    // Not `pass ? [] :`: under .not the assertion fails when it passes, and said the table was empty.
    // Under .not, the rows that matched are what's wrong; otherwise any rows show what is there instead.
    const matched = !!this.isNot && n > 0 && Object.keys(where).length > 0;
    const sample = pass === !!this.isNot ? await received.rows(table, matched ? where : {}, { limit: MAX_SHOWN }) : [];
    const want = count === undefined ? "a row" : `${count} row(s)`;
    return {
      pass,
      message: () =>
        `expected ${table} ${this.isNot ? "not " : ""}to have ${want} matching ${this.utils.stringify(where)}, found ${n}\n` +
        (sample.length ? `${matched ? "Matching" : "First"} rows in ${table}:\n${sample.map((r) => `  ${JSON.stringify(activeRedactor().row(table, r))}`).join("\n")}` : `${table} is empty`),
    };
  },
});
