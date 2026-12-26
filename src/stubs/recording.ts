import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { send, Upstream } from "../network/network.js";
import { bodySecret as namedSecret, oneBoundary, REDACTED, Redactor, redactMultipart, secretName } from "../reporting/redact.js";
import { sentBytes } from "./http-wire.js";
import type { GrpcAnswer, RecordedCall, StubResponse } from "./stub.js";
import { GrpcClient } from "../protocols/grpc-client.js";
import type { GrpcMethod, ProtoSchema } from "../protocols/grpc.js";

export interface RecorderNetwork {
  upstream: Upstream;
  roots: readonly string[];
}

/** One recorded exchange with the real service, as stored in the recordings file. */
export interface Recording {
  /** A parameter sent more than once (`?ids=1&ids=2`) is a list of its values, in order. */
  request: { method: string; path: string; query?: Record<string, string | string[]>; json?: unknown; body?: string };
  /** `grpc`: what a gRPC service answered (`status` is then 200, as HTTP/2 carries every gRPC answer). */
  /** `base64`: a reply that isn't UTF-8 text (an image, a PDF, Shift_JIS), byte for byte. */
  response: { status: number; headers?: Record<string, string>; json?: unknown; body?: string; base64?: string; grpc?: GrpcRecording };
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
    readonly redactor: Redactor,
  ) {
    this.#entries = entries;
  }

  /** `network`: the upstream proxy and the roots recording trusts. Default: direct, Node's bundled roots. */
  static async load(name: string, file: string, upstream: string, recording: boolean, network: RecorderNetwork = { upstream: Upstream.from({}), roots: tls.rootCertificates }, redactor = Redactor.from(undefined)) {
    return new Recorder(name, file, upstream, recording, await readRecordings(file), network, redactor);
  }

  /** What recording a call gets, or undefined to leave it unanswered. */
  async answer(call: RecordedCall): Promise<StubResponse | undefined> {
    const request = requestOf(call, this.redactor);
    const key = keyOf(request, this.redactor);
    const matches = this.#entries.filter((e) => keyOf(e.request, this.redactor) === key);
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
    const request = requestOf(call, this.redactor);
    const key = keyOf(request, this.redactor);
    const matches = this.#entries.filter((e) => e.response.grpc && keyOf(e.request, this.redactor) === key);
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

  /** Recordings made by this worker, to be merged into the file when the run ends, with secrets already hidden. */
  added() {
    return this.#added.map((e) => redactRecording(e, this.redactor));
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
      // The bytes the app sent, not `call.body`: that is their text, which a file upload or a gzip body doesn't survive.
      res = await send(url, { method: call.method, headers, body: ["GET", "HEAD"].includes(call.method) ? undefined : (sentBytes.get(call) ?? call.body) }, this.network.upstream, this.network.roots);
    } catch (e) {
      throw new Error(`slicetest: recording stub ${this.name}: ${call.method} ${url} failed: ${(e as Error).message}`);
    }
    const text = res.body.toString("utf8");
    const kept = Object.fromEntries(KEPT_HEADERS.flatMap((h) => (res.headers.has(h) ? [[h, res.headers.get(h)!]] : [])));
    const reply = { status: res.status, ...(Object.keys(kept).length ? { headers: kept } : {}) };
    if (!Buffer.from(text, "utf8").equals(res.body)) return { ...reply, base64: res.body.toString("base64") };
    const json = parse(text);
    return { ...reply, ...(json !== undefined ? { json } : text ? { body: text } : {}) };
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

function requestOf(call: RecordedCall, redactor: Redactor): Recording["request"] {
  const query = queryOf(call.query);
  return redactRequest(
    {
      method: call.method,
      path: call.path,
      ...(Object.keys(query).length ? { query } : {}),
      ...(call.json !== undefined ? { json: call.json } : call.body ? { body: call.body } : {}),
    },
    redactor,
  );
}

const FORM_BODY = /^[^\s=&]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/;

/**
 * A request with credential values replaced by `[redacted]`, so recordings can be committed and
 * replay whatever key the test environment uses. Applied to recordings and to calls alike before
 * they are compared. The built-in names apply even with `redact: false`: files already hold them redacted.
 */
export function redactRequest(r: Recording["request"], redactor = Redactor.from(undefined)): Recording["request"] {
  const param = (k: string) => secretName(k) || namedSecret(k) || redactor.param(k);
  const field = (k: string) => namedSecret(k) || redactor.key(k);
  const json = (v: unknown): unknown => {
    if (typeof v === "string") return redactor.string(v);
    if (Array.isArray(v)) return v.map(json);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" && field(k) ? REDACTED : json(x)]));
    return v;
  };
  const out = { ...r, path: redactor.string(r.path) };
  if (r.query) out.query = Object.fromEntries(Object.entries(r.query).map(([k, v]) => [k, Array.isArray(v) ? v.map((x) => (param(k) ? REDACTED : redactor.string(x))) : param(k) ? REDACTED : redactor.string(v)]));
  if (r.json !== undefined) out.json = json(r.json);
  if (r.body && FORM_BODY.test(r.body)) {
    const form = new URLSearchParams(r.body);
    if ([...form].some(([k, v]) => field(k) || redactor.string(v) !== v)) {
      out.body = [...form].map(([k, v]) => `${encodeURIComponent(k)}=${field(k) ? REDACTED : encodeURIComponent(redactor.string(v)).replace(/%5Bredacted%5D/g, REDACTED)}`).join("&");
    }
  } else if (r.body) {
    // One boundary, in the file and in what it is compared with: a new one each request never matched.
    const body = oneBoundary(r.body);
    out.body = redactMultipart(body, field, (part) => redactor.string(part)) ?? redactor.string(body);
  }
  return out;
}

// By what it is not: a label can be missing or `application/octet-stream` on a reply that is all credentials.
const BINARY_TYPE = /^(image\/(?!svg)|audio\/|video\/|font\/)|pdf|zip|officedocument|protobuf|wasm/i;

/** Credentials in a text reply kept as bytes: found through latin1, which maps each byte to one character and back. */
function redactBytes(base64: string, type: string | undefined, redactor: Redactor) {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.includes(0) || BINARY_TYPE.test(type ?? "")) return base64;
  return Buffer.from(redactor.body(bytes.toString("latin1")), "latin1").toString("base64");
}

/**
 * A recording as it may be committed. In the reply only strings are replaced, so the app that reads
 * the replay still gets the types it expects.
 */
export function redactRecording(e: Recording, redactor: Redactor): Recording {
  const { headers, json, body, base64, grpc, status } = e.response;
  return {
    request: redactRequest(e.request, redactor),
    response: {
      status,
      ...(headers ? { headers: redactor.headers(headers) } : {}),
      ...(json !== undefined ? { json: redactor.recorded(json) } : {}),
      ...(body !== undefined ? { body: redactor.body(body) } : {}),
      ...(base64 !== undefined ? { base64: redactBytes(base64, headers?.["content-type"], redactor) } : {}),
      ...(grpc
        ? {
            grpc: {
              ...grpc,
              messages: redactor.recorded(grpc.messages),
              ...(grpc.message ? { message: redactor.text(grpc.message) } : {}),
              ...(grpc.metadata ? { metadata: redactor.headers(grpc.metadata) } : {}),
            },
          }
        : {}),
    },
  };
}

function keyOf(request: Recording["request"], redactor: Redactor) {
  // Recordings made before redaction still match: both sides are compared redacted.
  const r = redactRequest(request, redactor);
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
  const { status, headers, json, body, base64 } = e.response;
  if (base64 !== undefined) return { status, headers, body: Buffer.from(base64, "base64") };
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
  const header = `# ${source}. Review before committing: credentials in queries, bodies and replies (api_key, access_token, client_secret, password, …, and what the config's redact lists) are replaced by ${REDACTED}, but other values are stored as sent.\n`;
  await writeFile(file, header + YAML.stringify(entries, { lineWidth: 0 }));
}
