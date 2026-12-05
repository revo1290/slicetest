import http2 from "node:http2";
import { statusName, type GrpcMethod, type ProtoSchema } from "./grpc.js";
import { decodeMessage } from "./grpc-decode.js";
import { encodeJson } from "./grpc-encode.js";
import { decodeStatusMessage, frame, metadataOf, unframe } from "./grpc-framing.js";
import { timeline } from "../reporting/timeline.js";

export interface GrpcCallOptions {
  /** Request metadata, e.g. `{ authorization: "Bearer t" }`. A `-bin` key takes base64. */
  metadata?: Record<string, string>;
  /** Deadline in milliseconds: past it the call ends with DEADLINE_EXCEEDED (and `grpc-timeout` tells the app). Default 10000. */
  timeout?: number;
}

/** What a gRPC call to the app returned. */
export interface GrpcResponse {
  /** `package.Service/Method`. */
  method: string;
  /** The request message(s) as sent, as JSON. */
  request: unknown;
  /** The status name: `OK`, `NOT_FOUND`, … */
  status: string;
  /** The status code: 0 for OK. */
  code: number;
  /** The message that came with an error status ("" with OK). */
  statusMessage: string;
  /** The reply message as JSON (the first one, for a stream); undefined when there was none. */
  message?: any;
  /** Every reply message, as JSON. */
  messages: any[];
  /** Response headers (initial metadata). */
  metadata: Record<string, string>;
  /** Trailing metadata, without grpc-status / grpc-message. */
  trailers: Record<string, string>;
  durationMs: number;
  /** Where the reply doesn't match the .proto, or isn't a valid gRPC response. */
  problems: string[];
}

const DEFAULT_TIMEOUT = 10_000;

/**
 * Calls the app's gRPC methods over HTTP/2 (plaintext, as `{{app.grpcPort}}` or `{{app.port}}` serves them):
 * `await grpc.call("orders.v1.Orders/PlaceOrder", { amount: 1200 })`. Messages are JSON, checked against the
 * app's `.proto` on the way out; replies are checked on the way back and every mismatch fails the scenario.
 */
export class GrpcClient {
  #session?: http2.ClientHttp2Session;
  #listeners: ((res: GrpcResponse) => void)[] = [];
  /** Calls made in the current scenario, oldest first. */
  readonly calls: GrpcResponse[] = [];

  constructor(
    /** `127.0.0.1:<port>` (plaintext), or a URL: `http://host:port`, `https://host` (TLS). */
    public address: string,
    readonly proto: ProtoSchema,
  ) {}

  /** Called with every response, e.g. to check it against the .proto or count coverage. */
  onResponse(fn: (res: GrpcResponse) => void) {
    this.#listeners.push(fn);
  }

  /**
   * Call `method` (`package.Service/Method`) with `message` (JSON; a list of messages for a client-streaming method).
   * Resolves with the status, whatever it is: a NOT_FOUND is a response to check, not an exception.
   */
  async call(method: string, message: unknown = {}, opts: GrpcCallOptions = {}): Promise<GrpcResponse> {
    const m = this.proto.require(method, "grpc.call()");
    const messages = m.clientStreaming ? (Array.isArray(message) ? message : [message]) : [message];
    const body = Buffer.concat(messages.map((msg, i) => frame(encodeJson(m.input, msg, `grpc.call(${m.key})${m.clientStreaming ? ` message ${i + 1}` : ""}`))));
    const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
    const start = performance.now();
    const res = await this.#send(m, body, opts.metadata ?? {}, timeout);
    res.request = m.clientStreaming ? messages : messages[0];
    res.durationMs = Math.round(performance.now() - start);
    timeline.set(res, { start, end: performance.now() });
    this.calls.push(res);
    for (const fn of this.#listeners) fn(res);
    return res;
  }

  /** Start of a scenario. */
  reset() {
    this.calls.length = 0;
  }

  close() {
    this.#session?.destroy();
    this.#session = undefined;
  }

  #connect() {
    // A restarted app is a new server: the old session's socket is gone.
    if (this.#session && !this.#session.closed && !this.#session.destroyed) return this.#session;
    const session = http2.connect(/^https?:\/\//.test(this.address) ? this.address : `http://${this.address}`);
    session.on("error", () => {});
    session.unref();
    this.#session = session;
    return session;
  }

  #send(m: GrpcMethod, body: Buffer, metadata: Record<string, string>, timeout: number): Promise<GrpcResponse> {
    return new Promise((resolve) => {
      const res: GrpcResponse = { method: m.key, request: undefined, status: "", code: -1, statusMessage: "", messages: [], metadata: {}, trailers: {}, durationMs: 0, problems: [] };
      const chunks: Buffer[] = [];
      let headers: http2.IncomingHttpHeaders = {};
      let trailers: http2.IncomingHttpHeaders | undefined;
      let settled = false;
      const finish = (code?: number, message?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== undefined) {
          res.code = code;
          res.statusMessage = message ?? "";
        } else {
          const src = trailers ?? headers;
          const raw = src["grpc-status"];
          if (raw === undefined) {
            res.code = 2;
            res.statusMessage = `the app's response has no grpc-status${headers[":status"] && Number(headers[":status"]) !== 200 ? ` (HTTP ${headers[":status"]})` : ""}`;
            res.problems.push(`not a gRPC response: HTTP ${headers[":status"] ?? "?"}, content-type ${headers["content-type"] ?? "missing"}, no grpc-status`);
          } else {
            res.code = Number(raw);
            // grpc-js sends grpc-message "OK" with OK; the field documents error statuses.
            res.statusMessage = res.code === 0 ? "" : decodeStatusMessage(src["grpc-message"] as string | undefined);
          }
          res.metadata = metadataOf(headers);
          if (trailers) res.trailers = metadataOf(trailers);
          if (headers[":status"] !== undefined && Number(headers[":status"]) !== 200) res.problems.push(`answered HTTP ${headers[":status"]}; gRPC responses are HTTP 200`);
          const type = String(headers["content-type"] ?? "");
          if (raw !== undefined && type && !/^application\/grpc/i.test(type)) res.problems.push(`content-type is ${type}, not application/grpc`);
          try {
            const frames = unframe(Buffer.concat(chunks), headers["grpc-encoding"] as string | undefined);
            frames.forEach((bytes, i) => {
              const { json, problems } = decodeMessage(m.output, bytes, m.serverStreaming ? `message ${i + 1}` : "");
              res.messages.push(json);
              res.problems.push(...problems);
            });
            if (!m.serverStreaming && res.code === 0 && frames.length !== 1) res.problems.push(`${m.key} answers with one message, the app sent ${frames.length} with OK`);
          } catch (e) {
            res.problems.push((e as Error).message);
          }
        }
        res.status = statusName(res.code);
        res.message = res.messages[0];
        resolve(res);
      };
      const timer = setTimeout(() => {
        finish(4, `slicetest: no answer within ${timeout}ms`);
        req?.close(http2.constants.NGHTTP2_CANCEL);
      }, timeout);
      let req: http2.ClientHttp2Stream | undefined;
      try {
        req = this.#connect().request({
          ":method": "POST",
          ":path": `/${m.key}`,
          "content-type": "application/grpc",
          te: "trailers",
          "grpc-timeout": `${Math.max(1, Math.ceil(timeout))}m`,
          ...metadata,
        });
      } catch (e) {
        finish(14, `slicetest: couldn't reach the app's gRPC server at ${this.address}: ${(e as Error).message}`);
        return;
      }
      req.on("response", (h) => (headers = h));
      req.on("trailers", (t) => (trailers = t));
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("error", (e) => finish(14, `slicetest: the call to ${this.address} failed: ${e.message}`));
      req.on("close", () => {
        if (Object.keys(headers).length === 0 && !trailers) finish(14, `slicetest: the app's gRPC server at ${this.address} closed the stream without answering${req!.rstCode ? ` (RST_STREAM ${req!.rstCode})` : ""}`);
        else finish();
      });
      req.end(body);
    });
  }
}
