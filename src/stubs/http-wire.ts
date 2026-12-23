import type http from "node:http";
import { parseForm } from "../protocols/form.js";
import { graphqlOf } from "../protocols/graphql.js";
import { requestUrl } from "../protocols/request-url.js";
import { timeline } from "../reporting/timeline.js";
import { isForm, parseJson, parseMultipart } from "./request-body.js";
import type { RecordedCall, StubResponse } from "./stub.js";

/** An HTTP request as a recorded call: body read, JSON, form and GraphQL parsed, and its timing started. */
export async function readHttpCall(req: http.IncomingMessage, res: http.ServerResponse, baseUrl: string): Promise<RecordedCall> {
  const start = performance.now();
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks);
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
