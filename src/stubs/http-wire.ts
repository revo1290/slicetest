import type http from "node:http";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { parseForm } from "../protocols/form.js";
import { graphqlOf } from "../protocols/graphql.js";
import { requestUrl } from "../protocols/request-url.js";
import { timeline } from "../reporting/timeline.js";
import { isForm, parseJson, parseMultipart } from "./request-body.js";
import type { RecordedCall, StubResponse } from "./stub.js";

/** A call's body as the app sent it, which a recording forwards; `call.body` is its text, decompressed. */
export const sentBytes = new WeakMap<RecordedCall, Buffer>();

const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const DECODERS: Record<string, (bytes: Buffer) => Promise<Buffer>> = {
  gzip: promisify(zlib.gunzip),
  "x-gzip": promisify(zlib.gunzip),
  br: promisify(zlib.brotliDecompress),
  zstd: promisify(zlib.zstdDecompress),
  // HTTP's deflate has zlib's header; some clients leave it out.
  deflate: (bytes) => inflate(bytes).catch(() => inflateRaw(bytes)),
};

/** The body with its Content-Encoding undone, as the provider would read it; as sent when it isn't what the header says. */
async function decode(raw: Buffer, encoding: string) {
  let out = raw;
  // Listed in the order they were applied.
  for (const name of encoding.split(",").map((e) => e.trim().toLowerCase()).reverse()) {
    if (!name || name === "identity") continue;
    const decoder = DECODERS[name];
    if (!decoder) return raw;
    try {
      out = await decoder(out);
    } catch {
      return raw;
    }
  }
  return out;
}

/** An HTTP request as a recorded call: body read, JSON, form and GraphQL parsed, and its timing started. */
export async function readHttpCall(req: http.IncomingMessage, res: http.ServerResponse, baseUrl: string): Promise<RecordedCall> {
  const start = performance.now();
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const sent = Buffer.concat(chunks);
  const raw = await decode(sent, req.headers["content-encoding"] ?? "");
  const body = raw.toString("utf8");
  const contentType = req.headers["content-type"] ?? "";
  const url = requestUrl(req.url, baseUrl);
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
  sentBytes.set(call, sent);
  call.graphql = graphqlOf(call);
  timeline.set(call, { start });
  res.once("close", () => (timeline.get(call)!.end = performance.now()));
  return call;
}

/** The call as if its body had been `body`. */
export function rewriteBody(call: RecordedCall, body: string) {
  call.body = body;
  call.json = parseJson(body);
  if (isForm(call.headers["content-type"])) call.form = parseForm(body);
  call.graphql = graphqlOf(call);
}

export function sendHttp(call: RecordedCall, res: http.ServerResponse, out: StubResponse) {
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
