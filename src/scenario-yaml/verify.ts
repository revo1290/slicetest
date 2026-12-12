import { expect } from "vitest";
import type { ExpectedStatus } from "../assertions/matchers.js";
import { schemaProblems } from "../assertions/schema.js";
import type { GrpcResponse } from "../protocols/grpc-client.js";
import type { GrpcStatus } from "../protocols/grpc.js";
import { visibleHtml } from "../protocols/html.js";
import type { HttpResponse } from "../protocols/http.js";
import { interpolate, type Vars } from "./interpolate.js";
import { check, subsetEquals, toMatchers } from "./matchers.js";

export function verifyGrpc(res: GrpcResponse, e: { status?: string | number; statusMessage?: unknown; message?: unknown; messages?: unknown[]; metadata?: Record<string, unknown>; trailers?: Record<string, unknown>; duration?: number | Record<string, unknown> } | undefined, vars: Vars) {
  // An error status is the app's exception: only a scenario that expects it passes.
  expect(res).toHaveGrpcStatus((interpolate(e?.status, vars) as GrpcStatus | undefined) ?? "OK");
  const what = `gRPC ${res.method}`;
  if (e?.statusMessage !== undefined) check(res.statusMessage, e.statusMessage, vars, `${what} status message`);
  if (e?.message !== undefined) check(res.message, e.message, vars, `${what} reply`);
  if (e?.messages !== undefined) check(res.messages, e.messages, vars, `${what} reply messages`);
  if (e?.metadata !== undefined) check(res.metadata, e.metadata, vars, `${what} metadata`);
  if (e?.trailers !== undefined) check(res.trailers, e.trailers, vars, `${what} trailers`);
  if (e?.duration !== undefined) {
    const want = interpolate(e.duration, vars);
    if (typeof want === "number" && res.durationMs > want) throw new Error(`${what}: expected an answer within ${want}ms, took ${res.durationMs}ms`);
    if (typeof want !== "number") check(res.durationMs, want, vars, `${what} response time (${res.durationMs}ms)`);
  }
}

export function verifyResponse(res: HttpResponse, e: { events?: Record<string, unknown>[]; cookies?: Record<string, Record<string, unknown> | null>; duration?: number | Record<string, unknown>; status?: ExpectedStatus; headers?: Record<string, unknown>; json?: unknown; text?: unknown; html?: unknown; schema?: string | object } | undefined, vars: Vars, base?: string) {
  if (e?.status !== undefined) expect(res).toHaveStatus(interpolate(e.status, vars) as never);
  if (e?.headers !== undefined) {
    // `null`: the response must not send that header (`x-powered-by: null`), as in `cookies`.
    const entries = Object.entries(e.headers).map(([k, v]) => [k.toLowerCase(), v] as const);
    for (const [name] of entries.filter(([, v]) => v === null)) {
      const sent = res.headers.get(name);
      if (sent !== null) throw new Error(`${res.method} ${res.url}: expected no ${name} header, got ${JSON.stringify(sent)}`);
    }
    check(Object.fromEntries(res.headers), Object.fromEntries(entries.filter(([, v]) => v !== null)), vars, "response headers");
  }
  if (e?.json !== undefined) check(res.json, e.json, vars, "response JSON");
  if (e?.text !== undefined) check(res.text, e.text, vars, "response text");
  if (e?.html !== undefined) check(visibleHtml(res.text), e.html, vars, "response html");
  if (e?.events !== undefined) {
    if (!res.events) throw new Error(`${res.method} ${res.url}: expected server-sent events, but the response is ${res.headers.get("content-type") ?? "without a content type"}, not text/event-stream`);
    const wanted = toMatchers(interpolate(e.events, vars)) as unknown[];
    let at = 0;
    for (const [i, want] of wanted.entries()) {
      const found = res.events.findIndex((ev, j) => j >= at && subsetEquals(want, ev));
      if (found < 0) {
        const shown = res.events.slice(0, 20).map((ev, j) => `  ${j}: ${JSON.stringify(ev).slice(0, 200)}`).join("\n");
        throw new Error(
          `${res.method} ${res.url}: expected event ${i + 1} of ${wanted.length}, ${JSON.stringify(e.events[i])}, ${at > 0 ? `after event ${at - 1}` : "in the stream"}; ${res.events.length} event(s) arrived:\n${shown || "  (none)"}${res.events.length > 20 ? "\n  …" : ""}`,
        );
      }
      at = found + 1;
    }
  }
  if (e?.cookies !== undefined) {
    for (const [name, attrs] of Object.entries(e.cookies)) {
      if (attrs === null) expect(res).not.toSetCookie(name);
      else expect(res).toSetCookie(name, toMatchers(interpolate(attrs, vars)) as Record<string, unknown>);
    }
  }
  if (e?.duration !== undefined) {
    const want = interpolate(e.duration, vars);
    if (typeof want === "number") expect(res).toRespondWithin(want);
    else check(res.durationMs, want, vars, `${res.method} ${res.url} response time (${res.durationMs}ms)`);
  }
  if (e?.schema !== undefined) {
    const problems = schemaProblems(e.schema, res.json, base);
    if (problems.length) throw new Error(`${res.method} ${res.url}: the response JSON doesn't match ${typeof e.schema === "string" ? e.schema : "the schema"}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  }
}
