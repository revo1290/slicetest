import { parseForm } from "../protocols/form.js";
import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { describeGraphQL, graphqlErrors, graphqlOf, type GraphQLCall } from "../protocols/graphql.js";
import { timeline } from "../reporting/timeline.js";
import { requestUrl } from "../protocols/request-url.js";
import { answerProblems, checkAnswer, conditionProblems, grpcConditions, isGrpcMethod } from "./grpc-answer.js";
import { compilePath, conditionMismatch, distance, matchConditions, matchPath, pathHint, splitQuery, type Matcher, type MatchOptions } from "./match.js";
import { isForm, parseJson, parseMultipart } from "./request-body.js";
import { decodeMessage, encodeJson, encodeStatusMessage, frame, metadataOf, statusCode, statusName, unframe, type GrpcMethod, type GrpcStatus, type ProtoSchema } from "../protocols/grpc.js";

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** Parsed JSON body, or undefined when the body isn't JSON. */
  json: any;
  /**
   * Fields of an `application/x-www-form-urlencoded` body (Stripe, Twilio, OAuth token requests),
   * with bracket keys nested as the providers read them: `metadata[order]=7&items[0][price]=p_1`
   * is `{ metadata: { order: "7" }, items: [{ price: "p_1" }] }`. For `multipart/form-data`, the
   * fields with files as `{ filename, type, size, text }`. Undefined for other bodies.
   */
  form?: Record<string, unknown>;
  /** Values captured by `:name` segments of the matching route's path. */
  params: Record<string, string>;
  /** Whether a registered route answered this call. */
  matched: boolean;
  /** What the stub answered, once it has. */
  response?: { status: number; headers: Record<string, string>; body: string };
  /** Answered by the fallback (e.g. an example from the provider's OpenAPI spec), not a registered route. */
  fallback?: boolean;
  /** The fault `chaos()` injected instead of the normal answer: `503`, `reset`. */
  fault?: string;
  /** The GraphQL operation, when the call is a GraphQL request. */
  graphql?: GraphQLCall;
  /** The gRPC side of a call to a gRPC stub; `json` is then the request message (a list of them for a client stream). */
  grpc?: GrpcCall;
}

/** A call to a gRPC stub: the method, the messages as JSON and what the stub answered. */
export interface GrpcCall {
  /** `package.Service/Method`. */
  method: string;
  /** Request messages as JSON (one, unless the method takes a client stream). */
  messages: unknown[];
  /** Request metadata (HTTP/2 headers without the transport ones); `-bin` values as sent, in base64. */
  metadata: Record<string, string>;
  /** The status the stub answered with (`OK`, `UNAVAILABLE`), once it has. */
  status?: string;
  /** The status message sent with an error status. */
  statusMessage?: string;
  /** Reply messages as JSON. */
  replies?: unknown[];
  /** The method streams its replies (`replies` is then the whole stream, even of one message). */
  serverStreaming?: boolean;
  /** Where the request doesn't match the .proto: unknown method, fields or enum values, wrong types. */
  problems: string[];
  /** Where the stub's reply doesn't match the .proto; the app got INTERNAL instead. */
  replyProblems: string[];
}

/** How a gRPC stub answers: a message, a server stream, or an error status. */
export interface GrpcAnswer {
  /** The reply message, as JSON (checked against the method's output type). */
  message?: unknown;
  /** The messages of a server-streaming reply. */
  stream?: unknown[];
  /** End with this status instead of OK (after `stream`'s messages, if any): `"NOT_FOUND"` or `{ status, message }`. */
  fail?: GrpcStatus | { status: GrpcStatus; message?: string };
  /** Response headers (initial metadata). */
  metadata?: Record<string, string>;
  /** Trailing metadata, sent with the status. */
  trailers?: Record<string, string>;
  /** Milliseconds between the messages of `stream`. */
  interval?: number;
}

export type GrpcResponder = GrpcAnswer | ((call: RecordedCall) => GrpcAnswer | Promise<GrpcAnswer>);

/** Conditions on a gRPC call: the request message as a subset (`json`) and its metadata. */
export interface GrpcMatchOptions {
  json?: unknown;
  metadata?: Record<string, Matcher>;
}

/**
 * Faults injected into a stub's answers, to test the app's retries, timeouts and
 * fallbacks. Random faults come from a seeded generator, so a failing run can be
 * replayed with the seed printed in the failure output.
 */
export interface ChaosOptions {
  /** Fail the first `n` calls, then answer normally: the shape of a retry test. */
  failFirst?: number;
  /** Share of calls (0–1) answered with one of `statuses`. */
  errorRate?: number;
  /** Error statuses to pick from. Default [500, 502, 503]; 429 and 503 come with `Retry-After: 1`. */
  statuses?: number[];
  /** Share of calls (0–1) whose connection is dropped without an answer. */
  networkErrorRate?: number;
  /** Extra delay for every call, in ms: a fixed value or a [min, max] range. */
  latency?: number | [number, number];
  /** Seed for the random choices. Default: `SLICETEST_CHAOS_SEED`, else random. */
  seed?: number;
}

/** `chaos()` on a gRPC stub: `statuses` are gRPC statuses. Default `["UNAVAILABLE", "INTERNAL", "UNKNOWN"]`. */
export interface GrpcChaosOptions extends Omit<ChaosOptions, "statuses"> {
  statuses?: GrpcStatus[];
}

export interface StubResponse {
  status?: number;
  headers?: Record<string, string>;
  /** Strings and bytes (`Uint8Array`, `ArrayBuffer`) are sent as they are; anything else as JSON. */
  body?: unknown;
}

/** One server-sent event: `[event, data]`, or `{ event, data, id }`. Data that isn't a string is sent as JSON. */
export type ServerSentEvent = [event: string, data: unknown] | { event?: string; data: unknown; id?: string };

/**
 * A streaming reply in Server-Sent Events format, as LLM APIs stream (Anthropic, OpenAI):
 * `stub("anthropic").on("POST", "/v1/messages").reply(sse([["message_start", {...}], ...]))`.
 */
export function sse(events: ServerSentEvent[], init: Omit<StubResponse, "body"> = {}): StubResponse {
  const body = events
    .map((e) => {
      const { event, data, id } = Array.isArray(e) ? { event: e[0], data: e[1], id: undefined } : e;
      const text = typeof data === "string" ? data : JSON.stringify(data);
      const lines = [...(id !== undefined ? [`id: ${id}`] : []), ...(event ? [`event: ${event}`] : []), ...text.split("\n").map((l) => `data: ${l}`)];
      return `${lines.join("\n")}\n\n`;
    })
    .join("");
  return { status: init.status ?? 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", ...init.headers }, body };
}

export type Responder = StubResponse | ((call: RecordedCall) => StubResponse | Promise<StubResponse>);

interface Route {
  method: string;
  path: string | RegExp;
  pattern?: RegExp;
  paramNames: string[];
  match: MatchOptions;
  respond: Responder;
  /** Remaining answers; Infinity unless limited with times()/once(). */
  remaining: number;
  delayMs: number;
  fault?: "reset";
  hits: number;
  /** Shown instead of `method path` in diagnostics. */
  label?: string;
  /** Not reported when never called. */
  optional?: boolean;
  /** How a gRPC route answers (`respond` is unused). */
  grpc?: GrpcResponder;
}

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

/**
 * A fake outbound service. The app is pointed at `url`; tests register routes
 * with `on()` and inspect what the app sent with `calls()`. A stub with a `.proto`
 * (`grpc` in the config) is a gRPC server instead: routes come from `grpc()`.
 */
export class Stub {
  #server: http.Server | http2.Http2Server;
  #sessions = new Set<http2.ServerHttp2Session>();
  #port = 0;
  #routes: Route[] = [];
  #calls: RecordedCall[] = [];
  #fallback?: (call: RecordedCall) => StubResponse | undefined | Promise<StubResponse | undefined>;
  /** Appended to the 501 answer for a call nothing could answer. */
  #hint?: string;
  #chaos?: { opts: ChaosOptions; seed: number; random: () => number; calls: number };
  /** Reply functions (and fallbacks) that threw: the app got a 500 / 502, the scenario must fail with the error. */
  #errors: { call: RecordedCall; error: unknown }[] = [];
  #grpcFallback?: (call: RecordedCall, method: GrpcMethod) => GrpcAnswer | undefined | Promise<GrpcAnswer | undefined>;
  /** `http://127.0.0.1:<port>`, or `127.0.0.1:<port>` for a gRPC stub (the form gRPC clients take). */
  url = "";

  private constructor(
    readonly name: string,
    /** The services a gRPC stub answers for; undefined for an HTTP stub. */
    readonly proto?: ProtoSchema,
  ) {
    if (proto) {
      const server = http2.createServer();
      server.on("session", (session) => {
        this.#sessions.add(session);
        session.on("close", () => this.#sessions.delete(session));
        session.on("error", () => {});
      });
      server.on("stream", (stream, headers) => {
        stream.on("error", () => {});
        this.#handleGrpc(stream as http2.ServerHttp2Stream, headers).catch(() => stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR));
      });
      this.#server = server;
      return;
    }
    this.#server = http.createServer((req, res) => {
      // An aborted request rejects while reading the body; don't let that crash the worker.
      this.#handle(req, res).catch(() => res.destroy());
    });
  }

  /** Serve a connection that arrived elsewhere, e.g. TLS the intercepting proxy terminated. */
  attach(socket: import("node:net").Socket) {
    this.#server.emit("connection", socket);
  }

  get port() {
    return this.#port;
  }

  static async start(name: string, opts: { proto?: ProtoSchema } = {}) {
    const stub = new Stub(name, opts.proto);
    await new Promise<void>((resolve) => stub.#server.listen(0, "127.0.0.1", resolve));
    stub.#port = (stub.#server.address() as AddressInfo).port;
    stub.url = opts.proto ? `127.0.0.1:${stub.#port}` : `http://127.0.0.1:${stub.#port}`;
    return stub;
  }

  #httpOnly(what: string) {
    if (this.proto) throw new Error(`slicetest: stub "${this.name}" is a gRPC stub (${this.proto.label}): use stub("${this.name}").grpc("${[...this.proto.methods.keys()][0]}") instead of ${what}`);
  }

  /**
   * Answer `method path`. `path` may contain `:name` segments (captured into
   * `call.params`) or be a RegExp; `method` may be `*`. Later routes win.
   * A query in `path` (`/search?q=tea`) is a condition on those parameters; others may come along.
   */
  on(method: string, path: string | RegExp, match: MatchOptions = {}): RouteBuilder {
    this.#httpOnly("on()");
    return this.#on(method, path, match);
  }

  /**
   * Answer a GraphQL operation, whatever path the app posts it to:
   * `stub("github").graphql("CreateIssue", { variables: { title: "Bug" } }).data({ createIssue: { issue: { number: 1 } } })`.
   * The operation is `operationName`, or the name in the document when the client sends none.
   */
  graphql(operation: string | RegExp, match: Omit<MatchOptions, "graphql"> & { variables?: unknown; path?: string | RegExp } = {}): GraphQLRouteBuilder {
    this.#httpOnly("graphql()");
    const { variables, path, ...rest } = match;
    const builder = this.#on("*", path ?? /.*/, { ...rest, graphql: { operation, variables } }, `GraphQL ${operation}${path ? ` at ${path}` : ""}`);
    const gql: GraphQLRouteBuilder = {
      ...builder,
      times: (n) => (builder.times(n), gql),
      once: () => (builder.once(), gql),
      delay: (ms) => (builder.delay(ms), gql),
      optional: () => (builder.optional(), gql),
      data: (data: unknown) => builder.reply(async (call) => ({ status: 200, body: { data: typeof data === "function" ? await data(call) : data } })),
      errors: (errors, data) => builder.reply({ status: 200, body: { errors: graphqlErrors(errors), ...(data === undefined ? {} : { data }) } }),
    };
    return gql;
  }

  /**
   * Answer a gRPC method of the stub's `.proto`: `stub("billing").grpc("billing.v1.Billing/Charge", { json: { amount: 1200 } }).reply({ id: "ch_1" })`.
   * `json` is a subset of the request message, `metadata` conditions on its metadata. Later routes win.
   * The method, the fields in `json` and the reply are checked against the .proto when the route is registered.
   */
  grpc(method: string, match: GrpcMatchOptions = {}): GrpcRouteBuilder {
    const proto = this.proto;
    if (!proto) throw new Error(`slicetest: stub "${this.name}" has no .proto: declare it as { name: "${this.name}", grpc: { proto: "path/to/service.proto" } } to answer gRPC`);
    const m = proto.require(method, `stub("${this.name}").grpc()`);
    const extra = Object.keys(match).filter((k) => k !== "json" && k !== "metadata");
    if (extra.length) throw new Error(`slicetest: stub("${this.name}").grpc(${m.key}): unknown condition ${extra.join(", ")} (gRPC routes take json and metadata)`);
    if (match.json !== undefined) {
      const problems = conditionProblems(m.clientStreaming ? m.input : m.input, m.clientStreaming && Array.isArray(match.json) ? match.json : [match.json]);
      if (problems.length) throw new Error(`slicetest: stub("${this.name}").grpc(${m.key}): the json condition can never match ${m.input.fullName.replace(/^\./, "")}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    }
    const builder = this.#on("POST", `/${m.key}`, grpcConditions(m, match), `gRPC ${m.key}`);
    const where = `stub("${this.name}").grpc(${m.key})`;
    const add = (answer: GrpcResponder) => {
      if (typeof answer !== "function") checkAnswer(m, answer, where);
      return builder.reply({ grpc: answer } as unknown as Responder);
    };
    const g: GrpcRouteBuilder = {
      times: (n) => (builder.times(n), g),
      once: () => (builder.once(), g),
      delay: (ms) => (builder.delay(ms), g),
      optional: () => (builder.optional(), g),
      reply: (message: unknown, opts: Pick<GrpcAnswer, "metadata" | "trailers"> = {}) => {
        if (m.serverStreaming) throw new Error(`slicetest: ${where}: the method streams its replies; answer with .stream([...])`);
        return add(typeof message === "function" ? async (call) => ({ ...opts, message: await (message as (c: RecordedCall) => unknown)(call) }) : { ...opts, message });
      },
      stream: (messages, opts = {}) => {
        if (!m.serverStreaming) throw new Error(`slicetest: ${where}: the method answers with one message; use .reply(message)`);
        return add(typeof messages === "function" ? async (call) => ({ ...opts, stream: await messages(call) }) : { ...opts, stream: messages });
      },
      fail: (status, message, opts = {}) => add({ ...opts, fail: { status, ...(message !== undefined ? { message } : {}) } }),
      answer: (answer) => add(answer),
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

  #on(method: string, fullPath: string | RegExp, fullMatch: MatchOptions, label?: string): RouteBuilder {
    const { path, match } = splitQuery(fullPath, fullMatch);
    const { pattern, paramNames } = compilePath(path);
    const route: Omit<Route, "respond"> = {
      method: method.toUpperCase(),
      path,
      pattern,
      paramNames,
      match,
      remaining: Infinity,
      delayMs: 0,
      hits: 0,
      label,
    };
    const add = (respond: Responder, extra: Partial<Route> = {}) => {
      const grpc = typeof respond === "object" && respond && "grpc" in respond ? { grpc: (respond as { grpc: GrpcResponder }).grpc } : {};
      this.#routes.unshift({ ...route, ...extra, ...grpc, respond });
      return this;
    };
    const builder: RouteBuilder = {
      times: (n) => ((route.remaining = n), builder),
      once: () => builder.times(1),
      delay: (ms) => ((route.delayMs = ms), builder),
      optional: () => ((route.optional = true), builder),
      reply: (statusOrResponse: number | Responder, body?: unknown, headers?: Record<string, string>) =>
        add(typeof statusOrResponse === "number" ? { status: statusOrResponse, body, headers } : statusOrResponse),
      replySequence: (responses) => {
        if (responses.length === 0) throw new Error("slicetest: replySequence() needs at least one response");
        let i = 0;
        return add(() => responses[Math.min(i++, responses.length - 1)]!);
      },
      networkError: () => add({}, { fault: "reset" }),
    };
    return builder;
  }

  /**
   * Inject faults into this stub's answers for the rest of the scenario:
   * `stub("payments").chaos({ failFirst: 2 })` to test a retry,
   * `chaos({ errorRate: 0.3, latency: [50, 200] })` to test resilience.
   * Calls that fault don't use up `once()` / `times()` routes.
   */
  chaos(opts: ChaosOptions | GrpcChaosOptions) {
    for (const key of ["errorRate", "networkErrorRate"] as const) {
      const v = opts[key];
      if (v !== undefined && !(v >= 0 && v <= 1)) throw new Error(`slicetest: chaos ${key} must be between 0 and 1, got ${v}`);
    }
    const statuses = opts.statuses as unknown[] | undefined;
    if (this.proto) {
      if (statuses && statuses.length === 0) throw new Error(`slicetest: chaos statuses of gRPC stub "${this.name}" must list gRPC statuses, e.g. ["UNAVAILABLE"]`);
      for (const st of statuses ?? []) {
        if (statusCode(st, `chaos statuses of gRPC stub "${this.name}"`) === 0) throw new Error(`slicetest: chaos statuses of gRPC stub "${this.name}": OK isn't a fault`);
      }
    } else if (statuses && (statuses.length === 0 || statuses.some((s) => !Number.isInteger(s) || (s as number) < 400 || (s as number) > 599))) {
      throw new Error(`slicetest: chaos statuses must be 4xx/5xx codes, got ${JSON.stringify(statuses)}`);
    }
    const envSeed = Number(process.env.SLICETEST_CHAOS_SEED);
    const seed = opts.seed ?? (Number.isInteger(envSeed) ? envSeed : Math.floor(Math.random() * 2 ** 31));
    this.#chaos = { opts: opts as ChaosOptions, seed, random: mulberry32(seed), calls: 0 };
    return this;
  }

  /** Calls `chaos()` answered with a fault. */
  faults() {
    return this.#calls.filter((c) => c.fault !== undefined);
  }

  /** The active `chaos()` settings and what they did, for failure output; undefined when off. */
  describeChaos() {
    const c = this.#chaos;
    if (!c) return undefined;
    const settings = Object.entries(c.opts)
      .filter(([k]) => k !== "seed")
      .map(([k, v]) => `${k} ${JSON.stringify(v)}`)
      .join(", ");
    return `chaos on ${this.name}: ${settings}; ${this.faults().length} of ${c.calls} calls faulted. Replay with SLICETEST_CHAOS_SEED=${c.seed}`;
  }

  /** Delay and fault for the next call, consuming the random sequence in a fixed order. */
  async #injectFault(): Promise<{ status: number } | "reset" | undefined> {
    const c = this.#chaos;
    if (!c) return undefined;
    const { opts, random } = c;
    const n = ++c.calls;
    const lat = opts.latency;
    const ms = lat === undefined ? 0 : Array.isArray(lat) ? lat[0] + Math.floor(random() * (lat[1] - lat[0] + 1)) : lat;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    const statuses = this.proto
      ? ((opts.statuses as unknown[] | undefined) ?? ["UNAVAILABLE", "INTERNAL", "UNKNOWN"]).map((st) => statusCode(st))
      : (opts.statuses ?? [500, 502, 503]);
    const pick = () => statuses[Math.floor(random() * statuses.length)]!;
    if (opts.failFirst !== undefined && n <= opts.failFirst) return { status: pick() };
    const roll = random();
    if (roll < (opts.networkErrorRate ?? 0)) return "reset";
    if (roll < (opts.networkErrorRate ?? 0) + (opts.errorRate ?? 0)) return { status: pick() };
    return undefined;
  }

  #fail(call: RecordedCall, req: http.IncomingMessage, res: http.ServerResponse, fault: { status: number } | "reset") {
    call.matched = true;
    if (fault === "reset") {
      call.fault = "reset";
      req.socket.destroy();
      return;
    }
    call.fault = String(fault.status);
    const retry = fault.status === 429 || fault.status === 503 ? { "retry-after": "1" } : undefined;
    this.#send(call, res, { status: fault.status, headers: retry, body: { error: "slicetest chaos", status: fault.status } });
  }

  /**
   * Calls received so far, optionally filtered by method, path and conditions (same syntax as `on()`).
   * On a gRPC stub: `calls("billing.v1.Billing/Charge", { json: { ... } })`.
   */
  calls(method?: string, fullPath?: string | RegExp, fullMatch?: MatchOptions): RecordedCall[];
  calls(grpcMethod: string, match?: GrpcMatchOptions): RecordedCall[];
  calls(method?: string, fullPath?: string | RegExp | GrpcMatchOptions, fullMatch: MatchOptions = {}): RecordedCall[] {
    if (this.proto && method !== undefined && method !== "*" && isGrpcMethod(method) && (fullPath === undefined || (typeof fullPath === "object" && !(fullPath instanceof RegExp)))) {
      const key = method.replace(/^\//, "");
      const m = this.proto.method(key);
      const match = (fullPath ?? {}) as GrpcMatchOptions;
      return this.calls("POST", `/${key}`, m ? grpcConditions(m, match) : { ...(match.json !== undefined ? { json: match.json } : {}), ...(match.metadata ? { headers: match.metadata } : {}) });
    }
    if (fullPath !== undefined && typeof fullPath === "object" && !(fullPath instanceof RegExp)) throw new TypeError(`slicetest: calls(${JSON.stringify(method)}, {...}): conditions without a path are for gRPC methods (package.Service/Method) on a gRPC stub`);
    const { path, match } = fullPath === undefined ? { path: undefined, match: fullMatch } : splitQuery(fullPath, fullMatch);
    const compiled = path === undefined ? undefined : compilePath(path);
    return this.#calls.filter(
      (c) =>
        (!method || method === "*" || c.method === method.toUpperCase()) &&
        (!compiled || matchPath(path!, compiled.pattern, c.path) !== undefined) &&
        matchConditions(match, c),
    );
  }

  /** Calls whose reply function or fallback threw, with the error; the app got a 500 (502 for a fallback). */
  handlerErrors() {
    return this.#errors;
  }

  unmatched() {
    return this.#calls.filter((c) => !c.matched);
  }

  /** Routes registered in this scenario that no call reached, except `optional()` ones. */
  unusedRoutes() {
    return this.#routes.filter((r) => r.hits === 0 && !r.optional).map((r) => r.label ?? `${r.method} ${r.path}`).reverse();
  }

  /** Human-readable list of registered routes, for diagnostics. */
  describeRoutes() {
    return this.#routes.map((r) => {
      const limit = Number.isFinite(r.remaining + r.hits) ? ` (${r.hits}/${r.remaining + r.hits} used)` : "";
      const keys = Object.keys(r.match).filter((k) => !(k === "graphql" && r.label));
      const cond = keys.length ? ` + ${keys.join("/")} conditions` : "";
      return `${r.label ?? `${r.method} ${r.path}`}${cond}${limit}`;
    });
  }

  /**
   * Why `call` wasn't answered, measured against the registered route it came closest to:
   * `closest route POST /v1/charges: json.amount: expected 100, got "100"`. Undefined without routes.
   */
  explain(call: RecordedCall): string | undefined {
    if (call.grpc) return this.#explainGrpc(call, call.grpc);
    let best: { route: Route; reasons: string[]; score: number } | undefined;
    for (const route of this.#routes) {
      const reasons: string[] = [];
      let score = 0;
      if (route.method !== "*" && route.method !== call.method) {
        reasons.push(`method is ${call.method}, the route takes ${route.method}`);
        score += 1;
      }
      if (!matchPath(route.path, route.pattern, call.path, route.paramNames)) {
        reasons.push(pathHint(route.path, call.path));
        score += 2 + (typeof route.path === "string" ? Math.min(distance(route.path, call.path) / 4, 3) : 1);
      }
      const why = conditionMismatch(route.match, call);
      if (why) {
        reasons.push(why);
        score += 1;
      }
      if (reasons.length === 0 && route.remaining <= 0) {
        reasons.push(`the route already answered its ${route.hits} call(s) (once() / times())`);
        score += 0.5;
      }
      if (!best || score < best.score) best = { route, reasons, score };
    }
    if (!best) return undefined;
    const label = best.route.label ?? `${best.route.method} ${best.route.path}`;
    return `closest route ${label}: ${best.reasons.join("; ") || "matches now (registered after the call arrived?)"}`;
  }

  #explainGrpc(call: RecordedCall, g: GrpcCall): string | undefined {
    if (this.proto && !this.proto.method(g.method)) {
      const near = this.proto.closest(g.method);
      return `${g.method} is not a method in ${this.proto.label}${near ? `; closest: ${near}` : ""}`;
    }
    let best: { route: Route; reasons: string[]; score: number } | undefined;
    for (const route of this.#routes) {
      const reasons: string[] = [];
      let score = 0;
      const routeMethod = typeof route.path === "string" ? route.path.slice(1) : String(route.path);
      if (routeMethod !== g.method) {
        reasons.push(`method is ${g.method}, the route is ${routeMethod}`);
        score += 2 + Math.min(distance(routeMethod, g.method) / 4, 3);
      }
      const why = conditionMismatch(route.match, call);
      if (why) {
        reasons.push(why.replace(/^header /, "metadata "));
        score += 1;
      }
      if (reasons.length === 0 && route.remaining <= 0) {
        reasons.push(`the route already answered its ${route.hits} call(s) (once() / times())`);
        score += 0.5;
      }
      if (!best || score < best.score) best = { route, reasons, score };
    }
    if (!best) return undefined;
    return `closest route ${best.route.label}: ${best.reasons.join("; ") || "matches now (registered after the call arrived?)"}`;
  }

  reset() {
    this.#routes = [];
    this.#calls = [];
    this.#chaos = undefined;
    this.#errors = [];
  }

  /**
   * Answer calls that no registered route matches, instead of failing with 501.
   * Return undefined to leave a call unanswered (it then fails the scenario as usual).
   * Kept across scenarios, unlike routes.
   */
  fallback(respond: ((call: RecordedCall) => StubResponse | undefined | Promise<StubResponse | undefined>) | undefined, hint?: string) {
    this.#fallback = respond;
    this.#hint = hint;
    return this;
  }

  /** `fallback()` for a gRPC stub: answer calls to methods of the .proto that no route matches (a recording, a default message). */
  grpcFallback(respond: ((call: RecordedCall, method: GrpcMethod) => GrpcAnswer | undefined | Promise<GrpcAnswer | undefined>) | undefined, hint?: string) {
    this.#grpcFallback = respond;
    this.#hint = hint;
    return this;
  }

  async close() {
    if (this.#server instanceof http.Server) this.#server.closeAllConnections();
    for (const s of this.#sessions) s.destroy();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  async #handleGrpc(stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) {
    const start = performance.now();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const proto = this.proto!;
    const key = String(headers[":path"] ?? "").replace(/^\//, "");
    const method = proto.method(key);
    const metadata = metadataOf(headers);
    const g: GrpcCall = { method: key, messages: [], metadata, ...(method?.serverStreaming ? { serverStreaming: true } : {}), problems: [], replyProblems: [] };
    const contentType = String(headers["content-type"] ?? "");
    let frames: Uint8Array[] = [];
    if (!/^application\/grpc(\+proto)?(;|$)/i.test(contentType)) g.problems.push(`not a gRPC request: content-type is ${contentType || "missing"} (${headers[":method"]} ${headers[":path"]})`);
    else {
      try {
        frames = unframe(raw, headers["grpc-encoding"] as string | undefined);
      } catch (e) {
        g.problems.push((e as Error).message);
      }
    }
    if (!method) {
      const near = proto.closest(key);
      g.problems.push(`${key} is not a method in ${proto.label}${near ? ` (closest: ${near})` : ""}`);
    } else {
      frames.forEach((bytes, i) => {
        const { json, problems } = decodeMessage(method.input, bytes, method.clientStreaming ? `message ${i + 1}` : "");
        g.messages.push(json);
        g.problems.push(...problems);
      });
      if (!method.clientStreaming && frames.length !== 1 && g.problems.length === 0) g.problems.push(`${key} takes one request message, ${frames.length} arrived`);
    }
    const json = method?.clientStreaming ? g.messages : g.messages[0];
    const call: RecordedCall = {
      method: "POST",
      path: `/${key}`,
      query: new URLSearchParams(),
      headers: Object.fromEntries(Object.entries(headers).filter(([k]) => !k.startsWith(":"))) as http.IncomingHttpHeaders,
      body: json === undefined ? "" : JSON.stringify(json),
      json,
      params: {},
      matched: false,
      grpc: g,
    };
    timeline.set(call, { start });
    stream.once("close", () => (timeline.get(call)!.end = performance.now()));
    this.#calls.push(call);
    if (!/^application\/grpc/i.test(contentType)) {
      stream.respond({ ":status": 415, "content-type": "text/plain" });
      stream.end(`slicetest: stub ${this.name} answers gRPC (content-type application/grpc), got ${contentType || "no content-type"}`);
      return;
    }
    if (!method) return this.#sendGrpc(call, stream, undefined, { fail: { status: "UNIMPLEMENTED", message: `slicetest: ${g.problems.at(-1)}` } }, false);

    let route: Route | undefined;
    for (const r of this.#routes) {
      if (r.remaining <= 0 || r.path !== call.path || !matchConditions(r.match, call)) continue;
      route = r;
      break;
    }
    if (route || this.#grpcFallback) {
      const fault = await this.#injectFault();
      if (fault === "reset") {
        call.matched = true;
        call.fault = "reset";
        stream.session?.destroy();
        return;
      }
      if (fault) {
        call.matched = true;
        call.fault = statusName(fault.status);
        return this.#sendGrpc(call, stream, method, { fail: { status: fault.status, message: "slicetest chaos" } }, false);
      }
    }
    if (!route) {
      let out: GrpcAnswer | undefined;
      try {
        out = await this.#grpcFallback?.(call, method);
      } catch (e) {
        this.#errors.push({ call, error: e });
        return this.#sendGrpc(call, stream, method, { fail: { status: "UNAVAILABLE", message: `slicetest: ${(e as Error).message}` } }, false);
      }
      if (!out) {
        const hint = this.#hint ? ` (${this.#hint})` : "";
        return this.#sendGrpc(call, stream, method, { fail: { status: "UNIMPLEMENTED", message: `slicetest: no stub for ${key}${hint}` } }, false);
      }
      call.matched = true;
      call.fallback = true;
      return this.#sendGrpc(call, stream, method, out, true);
    }
    call.matched = true;
    route.remaining--;
    route.hits++;
    if (route.delayMs > 0) await new Promise((r) => setTimeout(r, route.delayMs));
    if (route.fault === "reset") {
      stream.session?.destroy();
      return;
    }
    let answer: GrpcAnswer;
    try {
      answer = typeof route.grpc === "function" ? await route.grpc(call) : route.grpc!;
    } catch (e) {
      this.#errors.push({ call, error: e });
      return this.#sendGrpc(call, stream, method, { fail: { status: "UNKNOWN", message: `slicetest: stub handler threw: ${e}` } }, false);
    }
    return this.#sendGrpc(call, stream, method, answer, true);
  }

  /** `check`: the answer comes from the scenario (or a recording) and is checked against the .proto first. */
  async #sendGrpc(call: RecordedCall, stream: http2.ServerHttp2Stream, method: GrpcMethod | undefined, answer: GrpcAnswer, check: boolean) {
    const g = call.grpc!;
    let frames: Buffer[] = [];
    let messages: unknown[] = [];
    if (method && check) {
      const problems = answerProblems(method, answer);
      if (problems.length) {
        g.replyProblems.push(...problems);
        answer = { fail: { status: "INTERNAL", message: `slicetest: stub ${this.name}'s reply doesn't match ${method.output.fullName.replace(/^\./, "")}: ${problems.join("; ")}` } };
      }
    }
    if (method) {
      messages = answer.stream ?? (answer.message !== undefined || !answer.fail ? [answer.message ?? {}] : []);
      frames = messages.map((m) => frame(encodeJson(method.output, m, `stub ${this.name} reply`)));
    }
    const fail = answer.fail === undefined ? undefined : typeof answer.fail === "object" ? answer.fail : { status: answer.fail };
    const code = fail ? statusCode(fail.status) : 0;
    const trailers: http2.OutgoingHttpHeaders = { ...answer.trailers, "grpc-status": String(code), ...(fail?.message ? { "grpc-message": encodeStatusMessage(fail.message) } : {}) };
    g.status = statusName(code);
    if (fail?.message) g.statusMessage = fail.message;
    g.replies = messages;
    const replyJson = method?.serverStreaming ? messages : messages[0];
    call.response = { status: 200, headers: { ...answer.metadata }, body: replyJson === undefined ? "" : JSON.stringify(replyJson) };
    if (stream.destroyed || stream.closed) return;
    const head = { ":status": 200, "content-type": "application/grpc", ...answer.metadata };
    if (frames.length === 0) {
      stream.respond({ ...head, ...trailers }, { endStream: true });
      return;
    }
    stream.respond(head, { waitForTrailers: true });
    stream.once("wantTrailers", () => stream.sendTrailers(trailers));
    for (const [i, f] of frames.entries()) {
      if (i > 0 && answer.interval) await new Promise((r) => setTimeout(r, answer.interval));
      if (stream.destroyed) return;
      stream.write(f);
    }
    stream.end();
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const start = performance.now();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const body = raw.toString("utf8");
    const contentType = req.headers["content-type"] ?? "";
    const url = requestUrl(req.url, this.url);
    const call: RecordedCall = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      body,
      json: parseJson(body),
      form: isForm(contentType) ? parseForm(body) : /^multipart\/form-data/i.test(contentType) ? await parseMultipart(raw, contentType) : undefined,
      params: {},
      matched: false,
    };
    call.graphql = graphqlOf(call);
    timeline.set(call, { start });
    res.once("close", () => (timeline.get(call)!.end = performance.now()));
    this.#calls.push(call);

    let route: Route | undefined;
    for (const r of this.#routes) {
      if (r.remaining <= 0) continue;
      if (r.method !== "*" && r.method !== call.method) continue;
      const params = matchPath(r.path, r.pattern, call.path, r.paramNames);
      if (!params || !matchConditions(r.match, call)) continue;
      call.params = params;
      route = r;
      break;
    }
    // Faults only replace answers the stub would give: an unknown route still fails as unmatched.
    if (route || this.#fallback) {
      const fault = await this.#injectFault();
      if (fault) return this.#fail(call, req, res, fault);
    }
    if (!route) {
      let out: StubResponse | undefined;
      try {
        out = await this.#fallback?.(call);
      } catch (e) {
        this.#errors.push({ call, error: e });
        res.writeHead(502, { "content-type": "text/plain" }).end((e as Error).message);
        return;
      }
      if (!out) {
        const hint = this.#hint ? ` (${this.#hint})` : "";
        const what = call.graphql ? `${describeGraphQL(call.graphql)} (${call.method} ${call.path})` : `${call.method} ${call.path}`;
        res.writeHead(501, { "content-type": "text/plain" }).end(`slicetest: no stub for ${what}${hint}`);
        return;
      }
      call.matched = true;
      call.fallback = true;
      this.#send(call, res, out);
      return;
    }
    call.matched = true;
    route.remaining--;
    route.hits++;
    if (route.delayMs > 0) await new Promise((r) => setTimeout(r, route.delayMs));
    if (route.fault === "reset") {
      req.socket.destroy();
      return;
    }
    try {
      this.#send(call, res, typeof route.respond === "function" ? await route.respond(call) : route.respond);
    } catch (e) {
      this.#errors.push({ call, error: e });
      res.writeHead(500).end(`slicetest: stub handler threw: ${e}`);
    }
  }

  #send(call: RecordedCall, res: http.ServerResponse, out: StubResponse) {
    if (out.body instanceof ArrayBuffer || (ArrayBuffer.isView(out.body) && !(out.body instanceof Uint8Array))) {
      const view = out.body as ArrayBuffer | ArrayBufferView;
      out = { ...out, body: view instanceof ArrayBuffer ? new Uint8Array(view) : new Uint8Array(view.buffer, view.byteOffset, view.byteLength) };
    }
    const raw = out.body === undefined || typeof out.body === "string" || out.body instanceof Uint8Array;
    const headers = { ...out.headers };
    if (!raw && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
    const payload = raw ? (out.body as string | Uint8Array | undefined) : JSON.stringify(out.body);
    call.response = {
      status: out.status ?? 200,
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
      body: payload === undefined ? "" : typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8"),
    };
    res.writeHead(out.status ?? 200, headers);
    res.end(payload);
  }
}

/** A small seeded PRNG: the same seed gives the same faults on every run. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
