import { statusCode, typeName, type GrpcMethod } from "../protocols/grpc.js";
import { conditionToJson } from "../protocols/grpc-decode.js";
import { fromJson } from "../protocols/grpc-encode.js";
import { isAsymmetric, type MatchOptions } from "./match.js";
import type { GrpcAnswer, GrpcMatchOptions } from "./stub.js";

/** `package.Service/Method`, as gRPC methods are written. */
export function isGrpcMethod(s: string) {
  return /^\/?[\w.]+\/\w+$/.test(s);
}

/** What in a gRPC answer doesn't fit the method: its messages against the output type, and its shape. */
export function answerProblems(m: GrpcMethod, a: GrpcAnswer): string[] {
  if (!a || typeof a !== "object" || Array.isArray(a)) return [`an answer is { message }, { stream } or { fail }, got ${JSON.stringify(a)}`];
  const unknown = Object.keys(a).filter((k) => !["message", "stream", "fail", "metadata", "trailers", "interval"].includes(k));
  if (unknown.length) return [`unknown key ${unknown.join(", ")} in the answer (message, stream, fail, metadata, trailers, interval)`];
  const out: string[] = [];
  if (a.stream !== undefined && a.message !== undefined) out.push("an answer has message or stream, not both");
  if (a.stream !== undefined && !Array.isArray(a.stream)) out.push("stream must be a list of messages");
  if (a.stream !== undefined && !m.serverStreaming) out.push(`${m.key} answers with one message, not a stream`);
  if (a.message !== undefined && m.serverStreaming) out.push(`${m.key} streams its replies: answer with stream: [...]`);
  if (a.message !== undefined && a.fail !== undefined) out.push("an answer has message or fail, not both");
  if (a.fail !== undefined) {
    try {
      const code = statusCode(typeof a.fail === "object" ? (a.fail as { status: unknown }).status : a.fail, "fail");
      if (code === 0) out.push("fail takes an error status, not OK");
    } catch (e) {
      out.push((e as Error).message.replace(/^slicetest: /, ""));
    }
  }
  if (out.length) return out;
  const messages = Array.isArray(a.stream) ? a.stream : a.fail !== undefined && a.message === undefined ? [] : [a.message ?? {}];
  messages.forEach((msg, i) => out.push(...fromJson(m.output, msg, Array.isArray(a.stream) ? `stream.${i}` : "").problems));
  return out;
}

export function checkAnswer(m: GrpcMethod, a: GrpcAnswer, where: string) {
  const problems = answerProblems(m, a);
  if (problems.length) throw new Error(`slicetest: ${where}: the answer doesn't match ${typeName(m.output)}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
}

/** What a gRPC route may be given when it is registered: `json` and `metadata`, and a `json` the request type could ever match. */
export function checkGrpcConditions(stubName: string, m: GrpcMethod, match: GrpcMatchOptions) {
  const extra = Object.keys(match).filter((k) => k !== "json" && k !== "metadata");
  if (extra.length) throw new Error(`slicetest: stub("${stubName}").grpc(${m.key}): unknown condition ${extra.join(", ")} (gRPC routes take json and metadata)`);
  if (match.json === undefined) return;
  const problems = conditionProblems(m.input, m.clientStreaming && Array.isArray(match.json) ? match.json : [match.json]);
  if (problems.length) throw new Error(`slicetest: stub("${stubName}").grpc(${m.key}): the json condition can never match ${typeName(m.input)}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
}

/** gRPC conditions as HTTP ones on the recorded call: the message is its JSON, metadata its headers. */
export function grpcConditions(m: GrpcMethod, match: GrpcMatchOptions): MatchOptions {
  const json = match.json === undefined ? undefined : m.clientStreaming && Array.isArray(match.json) ? match.json.map((j) => conditionToJson(m.input, j)) : conditionToJson(m.input, match.json);
  return { ...(json !== undefined ? { json } : {}), ...(match.metadata ? { headers: match.metadata } : {}) };
}

/**
 * Fields of a `json` condition the request type can't have: a misspelt one would never match. Values are
 * checked only where they are plain JSON; matchers (`expect.any(String)`, RegExps, functions) are left alone.
 */
function conditionProblems(type: GrpcMethod["input"], values: unknown[]): string[] {
  return values.flatMap((v) => fromJson(type, plainPart(v)).problems);
}

function plainPart(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plainPart).filter((x) => x !== SKIP);
  if (isAsymmetric(v) || v instanceof RegExp || typeof v === "function") return SKIP;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (plainPart(x) === SKIP ? [[k, null]] : [[k, plainPart(x)]])));
  return v;
}

const SKIP = Symbol("matcher");
