import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { describeGraphQL, type GraphQLCall } from "../protocols/graphql.js";
import { Chaos, type ChaosOptions, type Fault, type GrpcChaosOptions } from "./chaos.js";
import { explainGrpc, explainHttp } from "./explain.js";
import { readGrpcCall, sendGrpc } from "./grpc-wire.js";
import { checkGrpcConditions, grpcConditions, isGrpcMethod } from "./grpc-answer.js";
import { compilePath, matchConditions, matchPath, splitQuery, type Matcher, type MatchOptions } from "./match.js";
import { readHttpCall, rewriteBody, sendHttp } from "./http-wire.js";
import { graphqlBuilder, grpcBuilder, httpRoute, newRoute, type GraphQLRouteBuilder, type GrpcRouteBuilder, type RouteBuilder } from "./route-builders.js";
import { RouteTable } from "./routes.js";
import { statusName, type GrpcMethod, type GrpcStatus, type ProtoSchema } from "../protocols/grpc.js";
import { sleep } from "../util/sleep.js";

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

type Probe = (call: RecordedCall) => { body?: string; times: number };
const probes = new WeakMap<Stub, Probe>();

/** `--mutate`: how a call's body reads, and how many calls it counts as. Not a method: it isn't for scenarios. */
export function probeCalls(stub: Stub, probe: Probe) {
  probes.set(stub, probe);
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
  #routes = new RouteTable();
  #calls: RecordedCall[] = [];
  #fallback?: (call: RecordedCall) => StubResponse | undefined | Promise<StubResponse | undefined>;
  /** Appended to the 501 answer for a call nothing could answer. */
  #hint?: string;
  #chaos?: Chaos;
  /** Reply functions (and fallbacks) that threw: the app got a 500 / 502, the scenario must fail with the error. */
  #errors: { call: RecordedCall; error: unknown }[] = [];
  /** Counts `reset()`s: a handler that fails after one belongs to the scenario before. */
  #generation = 0;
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

  /** The hint given to `fallback()`, as it ends a "no stub for" message. */
  get #hintNote() {
    return this.#hint ? ` (${this.#hint})` : "";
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
    return graphqlBuilder(this.#on("*", path ?? /.*/, { ...rest, graphql: { operation, variables } }, `GraphQL ${operation}${path ? ` at ${path}` : ""}`));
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
    checkGrpcConditions(this.name, m, match);
    return grpcBuilder(this.#route("POST", `/${m.key}`, grpcConditions(m, match), `gRPC ${m.key}`), m, `stub("${this.name}").grpc(${m.key})`);
  }

  #route(method: string, fullPath: string | RegExp, fullMatch: MatchOptions, label?: string) {
    return httpRoute(newRoute(method, fullPath, fullMatch, label), (route) => {
      this.#routes.add(route);
      return this;
    });
  }

  #on(method: string, fullPath: string | RegExp, fullMatch: MatchOptions, label?: string): RouteBuilder {
    return this.#route(method, fullPath, fullMatch, label).builder;
  }

  /**
   * Inject faults into this stub's answers for the rest of the scenario:
   * `stub("payments").chaos({ failFirst: 2 })` to test a retry,
   * `chaos({ errorRate: 0.3, latency: [50, 200] })` to test resilience.
   * Calls that fault don't use up `once()` / `times()` routes.
   */
  chaos(opts: ChaosOptions | GrpcChaosOptions) {
    this.#chaos = Chaos.create(opts, { name: this.name, grpc: !!this.proto });
    return this;
  }

  /** Calls `chaos()` answered with a fault. */
  faults() {
    return this.#calls.filter((c) => c.fault !== undefined);
  }

  /** The active `chaos()` settings and what they did, for failure output; undefined when off. */
  describeChaos() {
    return this.#chaos?.describe(this.name, this.faults().length);
  }

  #fail(call: RecordedCall, req: http.IncomingMessage, res: http.ServerResponse, fault: Fault) {
    call.matched = true;
    if (fault === "reset") {
      call.fault = "reset";
      req.socket.destroy();
      return;
    }
    call.fault = String(fault.status);
    const retry = fault.status === 429 || fault.status === 503 ? { "retry-after": "1" } : undefined;
    sendHttp(call, res, { status: fault.status, headers: retry, body: { error: "slicetest chaos", status: fault.status } });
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
    return this.#routes.unused();
  }

  /** Human-readable list of registered routes, for diagnostics. */
  describeRoutes() {
    return this.#routes.describe();
  }

  /**
   * Why `call` wasn't answered, measured against the registered route it came closest to:
   * `closest route POST /v1/charges: json.amount: expected 100, got "100"`. Undefined without routes.
   */
  explain(call: RecordedCall): string | undefined {
    return call.grpc ? explainGrpc(this.#routes, this.proto, call, call.grpc) : explainHttp(this.#routes, call);
  }

  reset() {
    this.#routes.clear();
    this.#calls = [];
    this.#chaos = undefined;
    this.#errors = [];
    this.#generation++;
  }

  /** `generation`: the one the call arrived in. */
  #failed(generation: number, call: RecordedCall, error: unknown) {
    if (generation === this.#generation) this.#errors.push({ call, error });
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
    const { call, method, contentType } = await readGrpcCall(this.proto!, stream, headers);
    const g = call.grpc!;
    const key = g.method;
    const generation = this.#generation;
    this.#calls.push(call);
    if (!/^application\/grpc/i.test(contentType)) {
      stream.respond({ ":status": 415, "content-type": "text/plain" });
      stream.end(`slicetest: stub ${this.name} answers gRPC (content-type application/grpc), got ${contentType || "no content-type"}`);
      return;
    }
    if (!method) return sendGrpc(this.name, call, stream, undefined, { fail: { status: "UNIMPLEMENTED", message: `slicetest: ${g.problems.at(-1)}` } }, false);

    const route = this.#routes.findGrpc(call);
    if (route || this.#grpcFallback) {
      const fault = await this.#chaos?.next();
      if (fault === "reset") {
        call.matched = true;
        call.fault = "reset";
        stream.session?.destroy();
        return;
      }
      if (fault) {
        call.matched = true;
        call.fault = statusName(fault.status);
        return sendGrpc(this.name, call, stream, method, { fail: { status: fault.status, message: "slicetest chaos" } }, false);
      }
    }
    if (!route) {
      let out: GrpcAnswer | undefined;
      try {
        out = await this.#grpcFallback?.(call, method);
      } catch (e) {
        this.#failed(generation, call, e);
        return sendGrpc(this.name, call, stream, method, { fail: { status: "UNAVAILABLE", message: `slicetest: ${(e as Error).message}` } }, false);
      }
      if (!out) {
        const hint = this.#hintNote;
        return sendGrpc(this.name, call, stream, method, { fail: { status: "UNIMPLEMENTED", message: `slicetest: no stub for ${key}${hint}` } }, false);
      }
      call.matched = true;
      call.fallback = true;
      return sendGrpc(this.name, call, stream, method, out, true);
    }
    call.matched = true;
    this.#routes.consume(route);
    if (route.delayMs > 0) await sleep(route.delayMs);
    if (route.fault === "reset") {
      stream.session?.destroy();
      return;
    }
    let answer: GrpcAnswer;
    try {
      answer = typeof route.grpc === "function" ? await route.grpc(call) : route.grpc!;
    } catch (e) {
      this.#failed(generation, call, e);
      return sendGrpc(this.name, call, stream, method, { fail: { status: "UNKNOWN", message: `slicetest: stub handler threw: ${e}` } }, false);
    }
    return sendGrpc(this.name, call, stream, method, answer, true);
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const call = await readHttpCall(req, res, this.url);
    const generation = this.#generation;
    const probed = probes.get(this)?.(call);
    if (probed?.body !== undefined) rewriteBody(call, probed.body);
    const times = probed?.times ?? 1;
    for (let i = 0; i < times; i++) this.#calls.push(call);

    const found = this.#routes.findHttp(call);
    const route = found?.route;
    if (found) call.params = found.params;
    // Faults only replace answers the stub would give: an unknown route still fails as unmatched.
    if (route || this.#fallback) {
      const fault = await this.#chaos?.next();
      if (fault) return this.#fail(call, req, res, fault);
    }
    if (!route) {
      let out: StubResponse | undefined;
      try {
        out = await this.#fallback?.(call);
      } catch (e) {
        this.#failed(generation, call, e);
        res.writeHead(502, { "content-type": "text/plain" }).end((e as Error).message);
        return;
      }
      if (!out) {
        const hint = this.#hintNote;
        const what = call.graphql ? `${describeGraphQL(call.graphql)} (${call.method} ${call.path})` : `${call.method} ${call.path}`;
        res.writeHead(501, { "content-type": "text/plain" }).end(`slicetest: no stub for ${what}${hint}`);
        return;
      }
      call.matched = true;
      call.fallback = true;
      sendHttp(call, res, out);
      return;
    }
    call.matched = true;
    this.#routes.consume(route);
    // A call that never happened leaves its route unused, which `strictStubs` reports.
    if (times === 0) route.hits--;
    if (route.delayMs > 0) await sleep(route.delayMs);
    if (route.fault === "reset") {
      req.socket.destroy();
      return;
    }
    try {
      sendHttp(call, res, typeof route.respond === "function" ? await route.respond(call) : route.respond);
    } catch (e) {
      this.#failed(generation, call, e);
      res.writeHead(500).end(`slicetest: stub handler threw: ${e}`);
    }
  }
}
