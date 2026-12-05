import type http from "node:http";
import type http2 from "node:http2";
import { statusCode, statusName, typeName, type GrpcMethod, type ProtoSchema } from "../protocols/grpc.js";
import { decodeMessage } from "../protocols/grpc-decode.js";
import { encodeJson } from "../protocols/grpc-encode.js";
import { encodeStatusMessage, frame, metadataOf, unframe } from "../protocols/grpc-framing.js";
import { timeline } from "../reporting/timeline.js";
import { answerProblems } from "./grpc-answer.js";
import type { GrpcAnswer, GrpcCall, RecordedCall } from "./stub.js";
import { sleep } from "../util/sleep.js";

/** A gRPC request as a recorded call; what is wrong with it (content type, framing, fields) is in `call.grpc.problems`. */
export async function readGrpcCall(proto: ProtoSchema, stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) {
  const start = performance.now();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks);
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
  return { call, method, contentType };
}

/** `check`: the answer comes from the scenario (or a recording) and is checked against the .proto first. */
export async function sendGrpc(stubName: string, call: RecordedCall, stream: http2.ServerHttp2Stream, method: GrpcMethod | undefined, answer: GrpcAnswer, check: boolean) {
  const g = call.grpc!;
  let frames: Buffer[] = [];
  let messages: unknown[] = [];
  if (method && check) {
    const problems = answerProblems(method, answer);
    if (problems.length) {
      g.replyProblems.push(...problems);
      answer = { fail: { status: "INTERNAL", message: `slicetest: stub ${stubName}'s reply doesn't match ${typeName(method.output)}: ${problems.join("; ")}` } };
    }
  }
  if (method) {
    messages = answer.stream ?? (answer.message !== undefined || !answer.fail ? [answer.message ?? {}] : []);
    frames = messages.map((m) => frame(encodeJson(method.output, m, `stub ${stubName} reply`)));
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
    if (i > 0 && answer.interval) await sleep(answer.interval);
    if (stream.destroyed) return;
    stream.write(f);
  }
  stream.end();
}
