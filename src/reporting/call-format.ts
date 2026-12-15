import type { GrpcResponse } from "../protocols/grpc-client.js";
import type { RecordedCall } from "../stubs/stub.js";

/** One gRPC call to the app, for the failure output. */
export function formatGrpcCall(r: GrpcResponse) {
  const reply = r.messages.length ? JSON.stringify(r.messages.length > 1 ? r.messages : r.message) : "";
  const shown = reply.length > 120 ? `${reply.slice(0, 120)}…` : reply;
  return `  ${r.method} → ${r.status}${r.statusMessage ? ` ${JSON.stringify(r.statusMessage)}` : ""} (${r.durationMs}ms)${shown ? `  ${shown}` : ""}`;
}

/** One stub call and its answer, for the failure output. */
export function formatStubCall(c: RecordedCall) {
  const body = c.body ? `  ${c.body.length > 120 ? `${c.body.slice(0, 120)}…` : c.body.replace(/\s+/g, " ")}` : "";
  const g = c.grpc;
  const answer = c.fault === "reset" ? "connection dropped" : g ? (g.status ?? "no answer") + (g.statusMessage ? ` ${JSON.stringify(g.statusMessage)}` : "") : c.response ? String(c.response.status) : c.matched ? "no answer" : "501";
  const why = !c.matched ? " (no route matched)" : c.fallback ? " (fallback)" : c.fault ? " (chaos)" : "";
  return `${describeStubCall(c)} → ${answer}${why}${body}`;
}

/** `POST /v1/charges?x=1`, or the method for a gRPC call. */
export function describeStubCall(c: RecordedCall) {
  return c.grpc ? c.grpc.method : `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`;
}

/** An app that retries, or reads a hundred feeds, makes the same line over and over: once, with how often. */
export function collapseRepeats(lines: readonly string[]) {
  const out: { line: string; times: number }[] = [];
  for (const line of lines) {
    const last = out.at(-1);
    if (last?.line === line) last.times++;
    else out.push({ line, times: 1 });
  }
  return out.map(({ line, times }) => (times > 1 ? line.replace(/(?=\n|$)/, `  (×${times})`) : line));
}
