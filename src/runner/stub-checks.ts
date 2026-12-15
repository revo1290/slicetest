import type { ProtoSchema } from "../protocols/grpc.js";
import type { OpenApiSpec } from "../protocols/openapi.js";
import { collapseRepeats, describeStubCall } from "../reporting/call-format.js";
import type { Recorder } from "../stubs/recording.js";
import { parseJson } from "../stubs/request-body.js";
import type { RecordedCall, Stub } from "../stubs/stub.js";

/** The specs the scenario's traffic is checked against. */
export interface Specs {
  app?: OpenApiSpec;
  stubs: Map<string, OpenApiSpec>;
  grpcApp?: ProtoSchema;
}

function header(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

/** What the stubs saw in a scenario that its body can't see on its own: calls nothing answered, replies that threw, traffic off the specs. */
export class StubChecks {
  constructor(
    private readonly stubs: Map<string, Stub>,
    private readonly specs: Specs,
    private readonly recorders: Map<string, Recorder>,
  ) {}

  unusedRoutes() {
    return [...this.stubs.values()].flatMap((s) => s.unusedRoutes().map((r) => `  ${s.name}: ${r}`));
  }

  /** "the OpenAPI spec", "the .proto files", or both: what the scenario's traffic is checked against. */
  contractNames() {
    const openapi = !!this.specs.app || this.specs.stubs.size > 0;
    const proto = !!this.specs.grpcApp || [...this.stubs.values()].some((s) => s.proto);
    return openapi && proto ? "the OpenAPI spec / .proto files" : proto ? "the .proto files" : "the OpenAPI spec";
  }

  contractLabel() {
    const names = this.contractNames();
    return names === "the OpenAPI spec" ? "OpenAPI mismatches" : names === "the .proto files" ? ".proto mismatches" : "OpenAPI / .proto mismatches";
  }

  /** Where a gRPC stub call, or the stub's reply, doesn't match the stub's .proto. */
  grpcProblems(name: string, call: RecordedCall) {
    const g = call.grpc;
    if (!g) return [];
    // An unknown method is already reported as an unmatched call, with the closest one.
    const request = this.stubs.get(name)!.proto!.method(g.method) ? g.problems.map((p) => `app → ${name}: ${g.method}: ${p}`) : [];
    return [...request, ...g.replyProblems.map((p) => `stub ${name} reply to ${g.method} (the real service couldn't answer this way): ${p}`)];
  }

  /** A call to a stub with an `openapi` spec, and the stub's reply to it, against that spec. */
  callProblems(name: string, spec: OpenApiSpec, call: RecordedCall): string[] {
    try {
      return this.#checkCall(name, spec, call);
    } catch (e) {
      return [`app → ${name}: ${call.method} ${call.path}: couldn't check against ${spec.file}: ${(e as Error).message}`];
    }
  }

  #checkCall(name: string, spec: OpenApiSpec, call: RecordedCall) {
    if (!call.matched) return []; // already reported as an unmatched call
    const req = { contentType: header(call.headers["content-type"]), body: call.json ?? call.body, query: call.query, headers: call.headers };
    const out = spec.checkRequest(call.method, call.path, req).map((c) => `app → ${name}: ${c}`);
    const res = call.response;
    if (res) {
      const body = res.body ? (parseJson(res.body) ?? res.body) : "";
      const problems = spec.checkResponse(call.method, call.path, { status: res.status, contentType: res.headers["content-type"], body, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v])) });
      out.push(...problems.map((c) => `stub ${name} reply (the real service wouldn't answer this way): ${c}`));
    }
    return out;
  }

  /** The calls the app made to stubs, and the stubs' replies, against the .proto files and OpenAPI specs of the stubs. */
  stubContract() {
    const out: string[] = [];
    for (const [name, stub] of this.stubs) if (stub.proto) for (const call of stub.calls()) out.push(...this.grpcProblems(name, call));
    for (const [name, spec] of this.specs.stubs) {
      for (const call of this.stubs.get(name)!.calls()) out.push(...this.callProblems(name, spec, call));
    }
    return out;
  }

  /**
   * Replies that threw. `since`: only those after the count noted per stub; `location`: with the
   * first line of the stack that is the project's own code.
   */
  handlerErrors({ since, location = false }: { since?: Map<string, number>; location?: boolean } = {}) {
    return [...this.stubs].flatMap(([name, s]) =>
      s
        .handlerErrors()
        .slice(since?.get(name) ?? 0)
        .map(({ call, error }) => {
          const where = location ? (error as Error)?.stack?.split("\n").find((l) => /^\s+at /.test(l) && !l.includes("node_modules") && !l.includes("node:"))?.trim() : undefined;
          return `  ${s.name}: ${describeStubCall(call)}: ${error instanceof Error ? error.message : String(error)}${where ? `\n    ${where}` : ""}`;
        }),
    );
  }

  unmatched() {
    return [...this.stubs.values()].flatMap((s) => {
      const calls = s.unmatched();
      if (calls.length === 0) return [];
      const routes = s.describeRoutes();
      return [
        ...collapseRepeats(
          calls.map((c) => {
            const why = s.explain(c);
            return `  ${s.name}: ${describeStubCall(c)}${why ? `\n    ${why}` : ""}`;
          }),
        ).flatMap((call) => call.split("\n")),
        `    registered on ${s.name}: ${routes.length ? routes.join(", ") : "(none)"}`,
        ...(this.recorders.has(s.name) ? [`    ${this.recorders.get(s.name)!.hint()}`] : []),
      ];
    });
  }
}
