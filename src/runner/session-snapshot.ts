import type { App } from "../environment/app.js";
import type { RequestReport } from "../reporting/session-report.js";
import { passedLine, type ScenarioView } from "./scenario-view.js";

/** Where the scenario's records stood at one moment, for `since()`. */
export interface RuntimeMark {
  calls: Map<string, number>;
  grpc: number;
  errors: Map<string, number>;
  contract: number;
  logs: Map<App, number>;
  queries?: number;
  mail: number;
  passed: Set<string>;
  blocked: Set<string>;
}

export function markOf(view: ScenarioView): RuntimeMark {
  return {
    calls: new Map([...view.stubs].map(([n, s]) => [n, s.calls().length])),
    grpc: view.grpc?.calls.length ?? 0,
    errors: new Map([...view.stubs].map(([n, s]) => [n, s.handlerErrors().length])),
    contract: view.contract.length,
    logs: new Map(view.processes.map((p) => [p, p.mark()])),
    queries: view.queryLog?.mark(),
    mail: view.mailbox?.messages().length ?? 0,
    passed: new Set(view.interceptor?.passedThrough),
    blocked: new Set(view.interceptor?.blocked),
  };
}

/** What happened since `mark`: the parts of `diagnostics()`, for one session request. */
export function since(view: ScenarioView, mark: RuntimeMark): Omit<RequestReport, "request" | "response" | "error" | "notes" | "changes" | "busy"> {
  const stubCalls: RequestReport["stubCalls"] = [];
  const contract = view.contract.slice(mark.contract).map((c) => `app: ${c}`);
  for (const [name, stub] of view.stubs) {
    const spec = view.specs.stubs.get(name);
    for (const c of stub.calls().slice(mark.calls.get(name) ?? 0)) {
      const sent = view.redactor.body(c.body);
      const body = sent ? (sent.length > 300 ? `${sent.slice(0, 300)}…` : sent) : undefined;
      if (c.grpc) {
        stubCalls.push({
          stub: name,
          method: "gRPC",
          path: c.grpc.method,
          matched: c.matched,
          ...(c.grpc.status ? { grpcStatus: c.grpc.status } : {}),
          ...(c.grpc.statusMessage ? { grpcMessage: c.grpc.statusMessage } : {}),
          ...(c.fallback ? { fallback: true } : {}),
          ...(c.fault ? { fault: c.fault } : {}),
          ...(!c.matched && stub.explain(c) ? { explain: stub.explain(c) } : {}),
          ...(body ? { body } : {}),
        });
        contract.push(...view.checks.grpcProblems(name, c));
        continue;
      }
      stubCalls.push({
        stub: name,
        method: c.method,
        path: c.path,
        ...(c.query.size ? { query: String(c.query) } : {}),
        // An unmatched call is answered 501 without being recorded as a response.
        ...(c.response ? { status: c.response.status } : !c.matched ? { status: 501 } : {}),
        matched: c.matched,
        ...(c.fallback ? { fallback: true } : {}),
        ...(c.fault ? { fault: c.fault } : {}),
        ...(!c.matched && stub.explain(c) ? { explain: stub.explain(c) } : {}),
        ...(body ? { body } : {}),
      });
      if (spec) contract.push(...view.checks.callProblems(name, spec, c));
    }
  }
  const queries = view.queryLog?.queries(mark.queries);
  const logsOf = (p: App) => (mark.logs.has(p) ? p.logs(mark.logs.get(p)) : p.logs());
  return {
    stubCalls,
    stubErrors: view.checks.handlerErrors({ since: mark.errors }),
    contract: [...new Set(contract)],
    ...(view.checks.contractLabel() !== "OpenAPI mismatches" ? { contractLabel: view.checks.contractLabel() } : {}),
    ...(queries ? { sql: { count: queries.length, shapes: queries.shapes().slice(0, 10) } } : {}),
    mail: (view.mailbox?.messages() ?? []).slice(mark.mail).map((m) => ({ from: m.from, to: m.to, subject: m.subject })),
    unstubbedHosts: [...(view.interceptor?.passedThrough ?? [])].filter((h) => !mark.passed.has(h)).map((h) => passedLine(view, h)),
    blockedHosts: [...(view.interceptor?.blocked ?? [])].filter((h) => !mark.blocked.has(h)),
    exits: view.processes.flatMap((p) => (p.exited ? [`${p.label} exited (code ${p.exited.code}, signal ${p.exited.signal}); it is restarted before the next request`] : [])),
    output: { app: logsOf(view.app), services: Object.fromEntries([...view.services].map(([n, s]) => [n, logsOf(s)])) },
  };
}
