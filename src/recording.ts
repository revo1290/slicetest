import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { send, Upstream } from "./network.js";
import type { GrpcAnswer, RecordedCall, StubResponse } from "./stub.js";
import { GrpcClient } from "./grpc-client.js";
import type { GrpcMethod, ProtoSchema } from "./grpc.js";

export interface RecorderNetwork {
  upstream: Upstream;
  roots: readonly string[];
}

/** One recorded exchange with the real service, as stored in the recordings file. */
export interface Recording {
  /** A parameter sent more than once (`?ids=1&ids=2`) is a list of its values, in order. */
  request: { method: string; path: string; query?: Record<string, string | string[]>; json?: unknown; body?: string };
  /** `grpc`: what a gRPC service answered (`status` is then 200, as HTTP/2 carries every gRPC answer). */
  response: { status: number; headers?: Record<string, string>; json?: unknown; body?: string; grpc?: GrpcRecording };
}

/** A gRPC answer in a recordings file: the status, its message, and the reply messages as JSON. */
export interface GrpcRecording {
  status: string;
  message?: string;
  messages: unknown[];
  metadata?: Record<string, string>;
}

/** gRPC request metadata not forwarded: transport headers, and what the client library sets for itself. */
const GRPC_HOP = ["content-type", "te", "grpc-timeout", "grpc-encoding", "grpc-accept-encoding", "user-agent", "content-length", "accept-encoding"];

/**
 * Response headers worth keeping. Everything else (dates, cookies, rate-limit
 * counters, request ids) is noise in a committed file, or a secret.
 */
const KEPT_HEADERS = ["content-type", "location", "retry-after", "link", "etag"];

/** Request headers not forwarded to the real service. */
const HOP_HEADERS = ["host", "connection", "content-length", "accept-encoding", "transfer-encoding", "keep-alive"];

/**
 * Replays recorded exchanges for calls no route matches and, in record mode,
 * forwards the calls it has no recording for to the real service and records
 * the answer. Identical requests replay their recordings in order within a
 * scenario; the last one repeats.
 */
export class Recorder {
  #entries: Recording[];
  #added: Recording[] = [];
  #seen = new Map<string, number>();

  private constructor(
    readonly name: string,
    readonly file: string,
    readonly upstream: string,
    readonly recording: boolean,
    entries: Recording[],
    readonly network: RecorderNetwork,
  ) {
    this.#entries = entries;
  }

  /** `network`: the upstream proxy and the roots recording trusts. Default: direct, Node's bundled roots. */
  static async load(name: string, file: string, upstream: string, recording: boolean, network: RecorderNetwork = { upstream: Upstream.from({}), roots: tls.rootCertificates }) {
    return new Recorder(name, file, upstream, recording, await readRecordings(file), network);
  }

  /** What recording a call gets, or undefined to leave it unanswered. */
  async answer(call: RecordedCall): Promise<StubResponse | undefined> {
    const request = requestOf(call);
    const key = keyOf(request);
    const matches = this.#entries.filter((e) => keyOf(e.request) === key);
    const n = this.#seen.get(key) ?? 0;
    this.#seen.set(key, n + 1);
    if (matches.length > 0 && (!this.recording || n < matches.length)) return toResponse(matches[Math.min(n, matches.length - 1)]!);
    if (!this.recording) return undefined;

    const entry: Recording = { request, response: await this.#forward(call) };
    this.#entries.push(entry);
    this.#added.push(entry);
    return toResponse(entry);
  }

  /** For a gRPC stub: the recorded answer to a call, or undefined to leave it unanswered. */
  async answerGrpc(call: RecordedCall, method: GrpcMethod, proto: ProtoSchema): Promise<GrpcAnswer | undefined> {
    const request = requestOf(call);
    const key = keyOf(request);
    const matches = this.#entries.filter((e) => e.response.grpc && keyOf(e.request) === key);
    const n = this.#seen.get(key) ?? 0;
    this.#seen.set(key, n + 1);
    if (matches.length > 0 && (!this.recording || n < matches.length)) return toGrpcAnswer(matches[Math.min(n, matches.length - 1)]!, method);
    if (!this.recording) return undefined;
    const entry: Recording = { request, response: { status: 200, grpc: await this.#forwardGrpc(call, method, proto) } };
    this.#entries.push(entry);
    this.#added.push(entry);
    return toGrpcAnswer(entry, method);
  }

  async #forwardGrpc(call: RecordedCall, method: GrpcMethod, proto: ProtoSchema): Promise<GrpcRecording> {
    this.#client ??= new GrpcClient(this.upstream, proto);
    const metadata = Object.fromEntries(Object.entries(call.grpc?.metadata ?? {}).filter(([k]) => !GRPC_HOP.includes(k)));
    const res = await this.#client.call(method.key, call.json ?? {}, { metadata, timeout: 30_000 });
    if (res.code === 14 && res.statusMessage.startsWith("slicetest:")) throw new Error(`slicetest: recording stub ${this.name}: ${method.key} at ${this.upstream} failed: ${res.statusMessage.replace(/^slicetest: /, "")}`);
    if (res.problems.length) throw new Error(`slicetest: recording stub ${this.name}: ${this.upstream} answered ${method.key} with what its .proto doesn't allow:\n${res.problems.map((p) => `  ${p}`).join("\n")}`);
    const kept = Object.fromEntries(Object.entries(res.metadata).filter(([k]) => !/^(date|server|content-length|x-envoy-|grpc-)/i.test(k) && !k.endsWith("-bin")));
    return {
      status: res.status,
      ...(res.statusMessage ? { message: res.statusMessage } : {}),
      messages: res.messages,
      ...(Object.keys(kept).length ? { metadata: kept } : {}),
    };
  }

  #client?: GrpcClient;

  /** Close the connection to a gRPC upstream. */
  close() {
    this.#client?.close();
  }

  /** Why a call went unanswered, for the stub's 501 reply. */
  hint() {
    return `no recording in ${this.file} either; run with SLICETEST_RECORD=${this.name} to record it from ${this.upstream}`;
  }

  /** Start of a scenario: identical requests replay from their first recording again. */
  reset() {
    this.#seen.clear();
  }

  /** Recordings made by this worker, to be merged into the file when the run ends. */
  added() {
    return this.#added;
  }

  async #forward(call: RecordedCall): Promise<Recording["response"]> {
    const url = new URL(this.upstream);
    // Keep a path prefix on the upstream (e.g. https://api.example.com/v2) in front of the call's path.
    url.pathname = url.pathname.replace(/\/$/, "") + call.path;
    url.search = call.query.toString();
    const headers = new Headers();
    for (const [k, v] of Object.entries(call.headers)) {
      if (v !== undefined && !HOP_HEADERS.includes(k)) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    let res: Awaited<ReturnType<typeof send>>;
    try {
      res = await send(url, { method: call.method, headers, body: ["GET", "HEAD"].includes(call.method) ? undefined : call.body }, this.network.upstream, this.network.roots);
    } catch (e) {
      throw new Error(`slicetest: recording stub ${this.name}: ${call.method} ${url} failed: ${(e as Error).message}`);
    }
    const text = res.body.toString("utf8");
    const kept = Object.fromEntries(KEPT_HEADERS.flatMap((h) => (res.headers.has(h) ? [[h, res.headers.get(h)!]] : [])));
    const json = parse(text);
    return {
      status: res.status,
      ...(Object.keys(kept).length ? { headers: kept } : {}),
      ...(json !== undefined ? { json } : text ? { body: text } : {}),
    };
  }
}

/** Query parameters by name, sorted; a repeated one as the list of its values. */
export function queryOf(params: URLSearchParams): Record<string, string | string[]> {
  return Object.fromEntries(
    [...new Set(params.keys())].sort((a, b) => a.localeCompare(b)).map((k) => {
      const all = params.getAll(k);
      return [k, all.length > 1 ? all : all[0]!];
    }),
  );
}

function requestOf(call: RecordedCall): Recording["request"] {
  const query = queryOf(call.query);
  return redactRequest({
    method: call.method,
    path: call.path,
    ...(Object.keys(query).length ? { query } : {}),
    ...(call.json !== undefined ? { json: call.json } : call.body ? { body: call.body } : {}),
  });
}

/** Credentials sent in a query, a form or JSON body: `api_key`, `key`, `access_token`, `client_secret`, `password`, `appid`, signatures. */
const SECRET = /^(api[-_]?key|apikey|key|(access|refresh|id|auth)[-_]?token|token|client[-_]?secret|app[-_]?secret|secret|password|passwd|appid|signature|sig|x-amz-(signature|credential|security-token))$/i;
/** In bodies, a bare `key` is usually data (a KV store's key, a record's key) that tells requests apart, not a credential. */
const bodySecret = (k: string) => SECRET.test(k) && k.toLowerCase() !== "key";
export const REDACTED = "[redacted]";
const FORM_BODY = /^[^\s=&]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/;

/**
 * A request with credential values replaced by `[redacted]`, so recordings can be committed and
 * replay whatever key the test environment uses. Applied to recordings and to calls alike before
 * they are compared.
 */
export function redactRequest(r: Recording["request"]): Recording["request"] {
  const out = { ...r };
  if (r.query) out.query = Object.fromEntries(Object.entries(r.query).map(([k, v]) => [k, !SECRET.test(k) ? v : Array.isArray(v) ? v.map(() => REDACTED) : REDACTED]));
  if (r.json !== undefined) out.json = redactJson(r.json);
  if (r.body && FORM_BODY.test(r.body)) {
    const form = new URLSearchParams(r.body);
    if ([...form.keys()].some(bodySecret)) {
      out.body = [...form].map(([k, v]) => `${encodeURIComponent(k)}=${bodySecret(k) ? REDACTED : encodeURIComponent(v)}`).join("&");
    }
  }
  return out;
}

function redactJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" && bodySecret(k) ? REDACTED : redactJson(x)]));
  return v;
}

function keyOf(request: Recording["request"]) {
  // Recordings made before redaction still match: both sides are compared redacted.
  const r = redactRequest(request);
  return JSON.stringify([r.method.toUpperCase(), r.path, sortKeys(r.query ?? {}), sortKeys(r.json ?? null), r.body ?? ""]);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)]));
  return v;
}

function toGrpcAnswer(e: Recording, method: GrpcMethod): GrpcAnswer {
  const g = e.response.grpc!;
  const fail = g.status !== "OK" ? { fail: { status: g.status, ...(g.message ? { message: g.message } : {}) } } : {};
  const body = method.serverStreaming ? { stream: g.messages } : g.messages.length ? { message: g.messages[0] } : {};
  return { ...body, ...fail, ...(g.metadata ? { metadata: g.metadata } : {}) } as GrpcAnswer;
}

function toResponse(e: Recording): StubResponse {
  const { status, headers, json, body } = e.response;
  // A string is sent as it is; a JSON string reply (`"ok"`) needs its quotes back.
  if (typeof json === "string") return { status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(json) };
  return { status, headers, body: json !== undefined ? json : (body ?? "") };
}

function parse(text: string) {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export async function readRecordings(file: string): Promise<Recording[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const doc = YAML.parse(text) as unknown;
  if (doc == null) return [];
  if (!Array.isArray(doc) || !doc.every((e) => e?.request?.method && e?.request?.path && typeof e?.response?.status === "number")) {
    throw new Error(`slicetest: ${file} is not a recordings file: expected a list of { request: { method, path }, response: { status } }`);
  }
  return doc as Recording[];
}

/** Append new recordings to `file`, skipping exact duplicates, keeping the order they were made in. */
export async function mergeRecordings(file: string, upstream: string, added: Recording[], source = `Recorded by slicetest from ${upstream}`) {
  const entries = await readRecordings(file);
  for (const e of added) if (!entries.some((x) => isDeepStrictEqual(x, e))) entries.push(e);
  await mkdir(path.dirname(file), { recursive: true });
  const header = `# ${source}. Review before committing: credentials in queries and bodies (api_key, access_token, client_secret, password, …) are replaced by ${REDACTED}, but other values are stored as sent.\n`;
  await writeFile(file, header + YAML.stringify(entries, { lineWidth: 0 }));
}
