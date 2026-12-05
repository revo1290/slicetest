import { graphqlErrors } from "../protocols/graphql.js";
import type { GrpcMethod, GrpcStatus } from "../protocols/grpc.js";
import { checkAnswer } from "./grpc-answer.js";
import { compilePath, splitQuery, type MatchOptions } from "./match.js";
import type { Route } from "./routes.js";
import type { GrpcAnswer, GrpcResponder, RecordedCall, Responder, Stub, StubResponse } from "./stub.js";

/** Builder returned by `stub.on()`. Finish it with `reply()` or `networkError()`. */
export interface RouteBuilder {
  /** Answer only the next `n` matching calls; later calls fall through to other routes. */
  times(n: number): RouteBuilder;
  once(): RouteBuilder;
  /** Wait before answering, e.g. to exercise the app's timeouts. */
  delay(ms: number): RouteBuilder;
  /** The app may or may not call this route: it isn't reported as unused (`strictStubs`). */
  optional(): RouteBuilder;
  reply(status: number, body?: unknown, headers?: Record<string, string>): Stub;
  reply(response: Responder): Stub;
  /** Answer each matching call with the next response in the list; the last one repeats. */
  replySequence(responses: StubResponse[]): Stub;
  /** Drop the connection without answering. */
  networkError(): Stub;
}

/** Builder returned by `stub.graphql()`: `reply()` as usual, or `data()` / `errors()` for a GraphQL answer. */
export interface GraphQLRouteBuilder extends RouteBuilder {
  times(n: number): GraphQLRouteBuilder;
  once(): GraphQLRouteBuilder;
  delay(ms: number): GraphQLRouteBuilder;
  optional(): GraphQLRouteBuilder;
  /** Answer `{ data }` (a function receives the call, with `call.graphql.variables`). */
  data(data: (call: RecordedCall) => unknown): Stub;
  data(data: unknown): Stub;
  /** Answer `{ errors, data }` with status 200, as GraphQL servers report resolver errors. */
  errors(errors: (string | { message: string; [k: string]: unknown })[], data?: unknown): Stub;
}

/** Builder returned by `stub.grpc()`. Finish it with `reply()`, `stream()`, `fail()`, `answer()` or `networkError()`. */
export interface GrpcRouteBuilder {
  /** Answer only the next `n` matching calls; later calls fall through to other routes. */
  times(n: number): GrpcRouteBuilder;
  once(): GrpcRouteBuilder;
  /** Wait before answering, e.g. to exercise the app's deadlines. */
  delay(ms: number): GrpcRouteBuilder;
  /** The app may or may not call this method: it isn't reported as unused (`strictStubs`). */
  optional(): GrpcRouteBuilder;
  /** Answer OK with this message (a function receives the call, with `call.json`). Checked against the method's output type. */
  reply(message: (call: RecordedCall) => unknown, opts?: Pick<GrpcAnswer, "metadata" | "trailers">): Stub;
  reply(message: unknown, opts?: Pick<GrpcAnswer, "metadata" | "trailers">): Stub;
  /** Answer a server-streaming method with these messages, then OK (or `opts.fail`). */
  stream(messages: unknown[] | ((call: RecordedCall) => unknown[] | Promise<unknown[]>), opts?: Omit<GrpcAnswer, "message" | "stream">): Stub;
  /** Answer with an error status: `fail("UNAVAILABLE")`, `fail("NOT_FOUND", "no such customer")`. */
  fail(status: GrpcStatus, message?: string, opts?: Pick<GrpcAnswer, "metadata" | "trailers">): Stub;
  /** Answer however `answer` says, e.g. a function that fails for some requests and replies to others. */
  answer(answer: GrpcResponder): Stub;
  /** Answer each matching call with the next answer in the list; the last one repeats. */
  replySequence(answers: GrpcAnswer[]): Stub;
  /** Drop the connection without answering: the app sees UNAVAILABLE. */
  networkError(): Stub;
}

/** Registers a finished route with the stub, which it returns. */
export type AddRoute = (route: Route) => Stub;

/** A route that isn't answered yet: `/search?q=tea` becomes the path `/search` with a query condition. */
export function newRoute(method: string, fullPath: string | RegExp, fullMatch: MatchOptions, label?: string): Omit<Route, "respond"> {
  const { path, match } = splitQuery(fullPath, fullMatch);
  const { pattern, paramNames } = compilePath(path);
  return { method: method.toUpperCase(), path, pattern, paramNames, match, remaining: Infinity, delayMs: 0, hits: 0, label };
}

/** The limits every builder offers, each returning `self()` so the chain keeps its own type. */
function limits<B>(route: RouteBuilder, self: () => B) {
  return {
    times: (n: number) => (route.times(n), self()),
    once: () => (route.once(), self()),
    delay: (ms: number) => (route.delay(ms), self()),
    optional: () => (route.optional(), self()),
  };
}

/** The answer step of a route: the builder `stub.on()` returns, and `answer` for the builders that wrap it. */
export function httpRoute(route: Omit<Route, "respond">, add: AddRoute) {
  const answer = (respond: Responder, extra: Partial<Route> = {}) => add({ ...route, ...extra, respond });
  const builder: RouteBuilder = {
    times: (n) => ((route.remaining = n), builder),
    once: () => builder.times(1),
    delay: (ms) => ((route.delayMs = ms), builder),
    optional: () => ((route.optional = true), builder),
    reply: (statusOrResponse: number | Responder, body?: unknown, headers?: Record<string, string>) =>
      answer(typeof statusOrResponse === "number" ? { status: statusOrResponse, body, headers } : statusOrResponse),
    replySequence: (responses) => {
      if (responses.length === 0) throw new Error("slicetest: replySequence() needs at least one response");
      let i = 0;
      return answer(() => responses[Math.min(i++, responses.length - 1)]!);
    },
    networkError: () => answer({}, { fault: "reset" }),
  };
  return { builder, answer };
}

export function graphqlBuilder(builder: RouteBuilder): GraphQLRouteBuilder {
  const gql: GraphQLRouteBuilder = {
    ...builder,
    ...limits(builder, () => gql),
    data: (data: unknown) => builder.reply(async (call) => ({ status: 200, body: { data: typeof data === "function" ? await data(call) : data } })),
    errors: (errors, data) => builder.reply({ status: 200, body: { errors: graphqlErrors(errors), ...(data === undefined ? {} : { data }) } }),
  };
  return gql;
}

/** `where` names the route in errors: `stub("billing").grpc(billing.v1.Billing/Charge)`. */
export function grpcBuilder(route: ReturnType<typeof httpRoute>, m: GrpcMethod, where: string): GrpcRouteBuilder {
  const { builder, answer } = route;
  const add = (grpc: GrpcResponder) => {
    if (typeof grpc !== "function") checkAnswer(m, grpc, where);
    return answer({}, { grpc });
  };
  const g: GrpcRouteBuilder = {
    ...limits(builder, () => g),
    reply: (message: unknown, opts: Pick<GrpcAnswer, "metadata" | "trailers"> = {}) => {
      if (m.serverStreaming) throw new Error(`slicetest: ${where}: the method streams its replies; answer with .stream([...])`);
      return add(typeof message === "function" ? async (call) => ({ ...opts, message: await (message as (c: RecordedCall) => unknown)(call) }) : { ...opts, message });
    },
    stream: (messages, opts = {}) => {
      if (!m.serverStreaming) throw new Error(`slicetest: ${where}: the method answers with one message; use .reply(message)`);
      return add(typeof messages === "function" ? async (call) => ({ ...opts, stream: await messages(call) }) : { ...opts, stream: messages });
    },
    fail: (status, message, opts = {}) => add({ ...opts, fail: { status, ...(message !== undefined ? { message } : {}) } }),
    answer: (response) => add(response),
    replySequence: (answers) => {
      if (answers.length === 0) throw new Error("slicetest: replySequence() needs at least one answer");
      for (const a of answers) checkAnswer(m, a, where);
      let i = 0;
      return add(() => answers[Math.min(i++, answers.length - 1)]!);
    },
    networkError: () => builder.networkError(),
  };
  return g;
}
