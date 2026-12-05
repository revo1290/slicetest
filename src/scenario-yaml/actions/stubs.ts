import { expect } from "vitest";
import type { OrderedCall } from "../../assertions/matchers.js";
import { graphqlErrors } from "../../protocols/graphql.js";
import type { MatchOptions } from "../../stubs/match.js";
import type { ChaosOptions } from "../../stubs/chaos.js";
import type { RouteBuilder } from "../../stubs/route-builders.js";
import { sse, type GrpcAnswer, type GrpcMatchOptions, type RecordedCall, type ServerSentEvent, type StubResponse } from "../../stubs/stub.js";
import { prepareReply, type PreparedReply } from "../files.js";
import { interpolate } from "../interpolate.js";
import { callVars, conditions, splitCall, type Action, type RunContext, type StepOf } from "./shared.js";

async function grpcRoute(step: StepOf<"stub">, { ctx, vars }: RunContext) {
    let route = ctx.stub(step.stub).grpc(interpolate(step.grpc, vars) as string, conditions(step.when, vars) as GrpcMatchOptions);
    if (step.times !== undefined) route = route.times(step.times);
    if (step.delay !== undefined) route = route.delay(step.delay);
    if (step.optional) route = route.optional();
    if (step.networkError) {
      route.networkError();
      return;
    }
    const answers = step.sequence ?? [step.fail !== undefined ? { fail: step.fail } : (step.reply ?? {})];
    // Without {{call.…}} an answer is fixed now, so stub.grpc() checks it against the .proto before the app calls.
    if (!JSON.stringify(answers).includes("{{call.")) {
      const fixed = answers.map((a) => grpcAnswer(interpolate(a, vars)));
      if (fixed.length === 1) route.answer(fixed[0]!);
      else route.replySequence(fixed);
      return;
    }
    let n = 0;
    route.answer((call) => grpcAnswer(interpolate(answers[Math.min(n++, answers.length - 1)], { ...vars, call: callVars(call) })));
    return;
}

async function httpRoute(step: StepOf<"stub">, { ctx, vars, base }: RunContext) {
    const stub = ctx.stub(step.stub);
    let route: RouteBuilder;
    if (step.graphql !== undefined) {
      const { variables, ...when } = conditions(step.when, vars) as MatchOptions & { variables?: unknown };
      route = stub.graphql(interpolate(step.graphql, vars) as string, { ...when, variables });
    } else {
      const [method, path] = splitCall(step.on!);
      route = stub.on(method, interpolate(path, vars) as string, conditions(step.when, vars));
    }
    if (step.times !== undefined) route = route.times(step.times);
    if (step.delay !== undefined) route = route.delay(step.delay);
    if (step.optional) route = route.optional();
    // Replies are interpolated when a call arrives, so they can echo it: {{call.params.id}}, {{call.json.name}}, {{call.variables.id}}.
    const answer = (prepared: PreparedReply) => (call: RecordedCall) => {
      const { sse: events, data, errors, ...response } = interpolate(prepared.template, { ...vars, call: callVars(call) }) as StubResponse & { sse?: ServerSentEvent[]; data?: unknown; errors?: (string | { message: string })[] };
      if (prepared.bytes) return { ...response, body: prepared.bytes };
      if (data !== undefined || errors !== undefined) {
        return { status: 200, ...response, body: { ...(errors ? { errors: graphqlErrors(errors) } : {}), ...(data !== undefined ? { data } : {}) } };
      }
      return events ? sse(events, response) : response;
    };
    if (step.networkError) route.networkError();
    else if (step.sequence) {
      let n = 0;
      const seq = await Promise.all(step.sequence.map((r) => prepareReply(r, vars, base)));
      route.reply((call) => answer(seq[Math.min(n++, seq.length - 1)]!)(call));
    } else route.reply(answer(await prepareReply(step.reply ?? {}, vars, base)));
    return;
}

export const stubAction: Action<StepOf<"stub">> = {
  label: (step) => `stub ${step.stub} ${step.on ?? (step.grpc !== undefined ? `gRPC ${step.grpc}` : `GraphQL ${step.graphql}`)}`,
  run: (step, run) => (step.grpc !== undefined ? grpcRoute(step, run) : httpRoute(step, run)),
};

export const receivedAction: Action<StepOf<"received">> = {
  label: (step) => `received ${step.received}${step.call ? ` ${step.call}` : step.graphql ? ` GraphQL ${step.graphql}` : step.grpc ? ` gRPC ${step.grpc}` : ""}`,
  async run(step, { ctx, vars, base }) {
    const stub = ctx.stub(step.received);
    if (step.grpc !== undefined) {
      const m = interpolate(step.grpc, vars) as string;
      const match = conditions(step.when, vars) as GrpcMatchOptions;
      if (step.times === undefined) expect(stub).toHaveReceived(m, match);
      else expect(stub).toHaveReceivedTimes(step.times, m, match);
      return;
    }
    const [method, path] = step.call ? splitCall(step.call) : [undefined, undefined];
    const { variables, ...match } = conditions(step.when, vars) as MatchOptions & { variables?: unknown };
    if (step.graphql !== undefined) match.graphql = { operation: interpolate(step.graphql, vars) as string, variables };
    const p = path && (interpolate(path, vars) as string);
    if (step.times === undefined) expect(stub).toHaveReceived(method ?? "*", p ?? /.*/, match);
    else expect(stub).toHaveReceivedTimes(step.times, method, p, match);
  },
};

export const orderAction: Action<StepOf<"order">> = {
  label: (step) => `order ${step.order.map((o) => (typeof o === "string" ? o : `${o.stub} ${o.call ?? o.grpc}`)).join(" → ")}`,
  async run(step, { ctx, vars, base }) {
    const calls = step.order.map((o): OrderedCall => {
      const [name, call, when] = typeof o === "string" ? [o.slice(0, o.search(/\s/)), o.slice(o.search(/\s/)).trim(), undefined] : [o.stub, o.call ?? o.grpc!, o.when];
      // "<stub> package.Service/Method": one word after the stub's name.
      if (typeof o === "string" ? !/\s/.test(call) : o.grpc !== undefined) return [name, interpolate(call, vars) as string, conditions(when, vars) as GrpcMatchOptions];
      const [method, p] = splitCall(interpolate(call, vars) as string);
      return [name, method, p, conditions(when, vars)];
    });
    expect(ctx.stub).toHaveReceivedInOrder(calls);
    return;
  },
};

export const chaosAction: Action<StepOf<"chaos">> = {
  label: (step) => `chaos ${step.chaos}`,
  async run(step, { ctx, vars, base }) {
    const { chaos, name: _, ...opts } = step as typeof step & { name?: string };
    ctx.stub(chaos).chaos(opts as ChaosOptions);
    return;
  },
};

/** A YAML gRPC answer: `fail` also takes `{ status, message, metadata, trailers }`. */
function grpcAnswer(raw: unknown): GrpcAnswer {
  const { fail, ...rest } = raw as GrpcAnswer & { fail?: unknown };
  if (!fail || typeof fail !== "object") return { ...rest, ...(fail !== undefined ? { fail: fail as GrpcAnswer["fail"] } : {}) };
  const { status, message, metadata, trailers } = fail as { status: GrpcAnswer["fail"] & {}; message?: string; metadata?: Record<string, string>; trailers?: Record<string, string> };
  return { ...rest, fail: { status: status as never, message }, ...(metadata ? { metadata: { ...rest.metadata, ...metadata } } : {}), ...(trailers ? { trailers: { ...rest.trailers, ...trailers } } : {}) };
}
