import type { GrpcReply } from "../step.js";
import { CALL, GRPC_CONDITION_KEYS, GRPC_METHOD, HTTP_CONDITION_KEYS, isGrpcStatusName, isMapping, isNameMap, mapping, nonEmptyString, type StepCheck, type StepRules } from "./check.js";

const RESPONSE_KEYS = ["status", "headers", "body", "file", "sse", "data", "errors"];
const GRPC_REPLY_KEYS = ["message", "stream", "metadata", "trailers", "interval", "fail"];
const GRPC_FAIL_KEYS = ["status", "message", "metadata", "trailers"];
const SSE_KEYS = ["event", "data", "id"];

export const stub: StepRules = {
  keys: ["on", "graphql", "grpc", "fail", "when", "reply", "sequence", "networkError", "times", "delay", "optional"],
  before: nonEmptyString,
  after(c) {
    const { raw, node, fail, call } = c;
    if ([raw.on, raw.graphql, raw.grpc].filter((x) => x !== undefined).length !== 1) fail(node, "a stub step needs one of `on` (e.g. `on: POST /hook`), `graphql` (e.g. `graphql: GetUser`) or `grpc` (e.g. `grpc: billing.v1.Billing/Charge`)");
    call("on");
    if (raw.grpc !== undefined) checkGrpcStub(c);
    else checkHttpStub(c);
    checkRouteOptions(c);
  },
};

function checkRouteOptions({ raw, at, fail, number }: StepCheck) {
  number("times");
  number("delay");
  if (raw.optional !== undefined && typeof raw.optional !== "boolean") fail(at("optional"), "`optional` must be true or false");
}

function checkGrpcStub(c: StepCheck) {
  const { raw, node, at, fail } = c;
  const answers = ["reply", "sequence", "networkError", "fail"].filter((k) => raw[k] !== undefined);
  if (answers.length !== 1) fail(node, "a gRPC stub step needs exactly one of reply / sequence / fail / networkError");
  if (raw.reply !== undefined) checkGrpcReply(c, raw.reply, "reply");
  if (raw.fail !== undefined) checkGrpcFail(c, raw.fail, "fail");
  if (raw.sequence !== undefined) {
    if (!Array.isArray(raw.sequence) || raw.sequence.length === 0) fail(at("sequence"), "`sequence` must be a non-empty list of answers");
    for (const r of raw.sequence as unknown[]) checkGrpcReply(c, r, "sequence");
  }
}

function checkGrpcReply(c: StepCheck, r: unknown, where: string) {
  const { at, fail } = c;
  if (!isMapping(r)) return fail(at(where), `each gRPC answer is a mapping such as { message: { id: ch_1 } }, { stream: [...] } or { fail: UNAVAILABLE }`);
  for (const k of Object.keys(r)) if (!GRPC_REPLY_KEYS.includes(k)) fail(at(where), `unknown key "${k}" in a gRPC ${where} (allowed: ${GRPC_REPLY_KEYS.join(", ")})`);
  const g = r as GrpcReply;
  if (g.message !== undefined && g.stream !== undefined) fail(at(where), "a gRPC answer has `message` or `stream`, not both");
  if (g.stream !== undefined && !Array.isArray(g.stream)) fail(at(where), "`stream` is a list of messages");
  if (g.fail !== undefined && g.message !== undefined) fail(at(where), "a gRPC answer has `message` or `fail`, not both");
  if (g.fail !== undefined) checkGrpcFail(c, g.fail, where);
  if (g.interval !== undefined && !(typeof g.interval === "number" && g.interval >= 0)) fail(at(where), "`interval` is the milliseconds between the messages of `stream`");
  for (const k of ["metadata", "trailers"] as const) {
    if (g[k] !== undefined && !isNameMap(g[k])) fail(at(where), `\`${k}\` maps names to strings`);
  }
}

function checkGrpcFail({ at, fail }: StepCheck, f: unknown, where: string) {
  const status = isMapping(f) ? f.status : f;
  if (isMapping(f)) for (const k of Object.keys(f)) if (!GRPC_FAIL_KEYS.includes(k)) fail(at(where), `unknown key "${k}" in fail (allowed: ${GRPC_FAIL_KEYS.join(", ")})`);
  if (!(isGrpcStatusName(status) || (Number.isInteger(status) && (status as number) >= 1 && (status as number) <= 16))) {
    fail(at(where), `\`fail\` is a gRPC status such as UNAVAILABLE or NOT_FOUND (or { status, message }), got ${JSON.stringify(f)}`);
  }
}

function checkHttpStub(c: StepCheck) {
  const { raw, node, at, fail, keysOf } = c;
  if (raw.fail !== undefined) fail(at("fail"), "`fail` answers a gRPC method with an error status: use it with `grpc: package.Service/Method`, or reply with an HTTP status");
  const answers = ["reply", "sequence", "networkError"].filter((k) => raw[k] !== undefined);
  if (answers.length !== 1) fail(node, "a stub step needs exactly one of reply / sequence / networkError");
  keysOf("reply", RESPONSE_KEYS);
  const replies = [["reply", raw.reply], ...((Array.isArray(raw.sequence) ? raw.sequence : []) as unknown[]).map((r) => ["sequence", r] as const)] as const;
  for (const [where, r] of replies) {
    if (!r || typeof r !== "object") continue;
    checkHttpReply(c, r as Record<string, unknown>, where);
  }
  if (raw.sequence !== undefined && (!Array.isArray(raw.sequence) || raw.sequence.length === 0)) fail(at("sequence"), "`sequence` must be a non-empty list of responses");
}

function checkHttpReply({ raw, at, fail }: StepCheck, reply: Record<string, unknown>, where: string) {
  const { body, sse, data, errors, file } = reply;
  if (file !== undefined) {
    if (typeof file !== "string" || !file) fail(at(where), "`file` is a path relative to the scenario file, e.g. fixtures/charge.json");
    if (body !== undefined || sse !== undefined || data !== undefined || errors !== undefined) fail(at(where), "a reply has `file` instead of `body`, `sse`, `data` or `errors`");
  }
  if (data !== undefined || errors !== undefined) {
    if (raw.graphql === undefined) fail(at(where), "`data` and `errors` answer a GraphQL operation: use them with `graphql: <operation>`, or send `body`");
    if (body !== undefined || sse !== undefined) fail(at(where), "a GraphQL reply has `data` / `errors`, not `body` or `sse`");
    if (errors !== undefined && !(Array.isArray(errors) && errors.every((e) => typeof e === "string" || (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string")))) {
      fail(at(where), "`errors` must be a list of messages or { message, path, extensions }");
    }
  }
  if (sse === undefined) return;
  if (body !== undefined) fail(at(where), "a reply has either `body` or `sse`, not both");
  if (!Array.isArray(sse) || sse.some((e) => !isMapping(e) || !("data" in e) || Object.keys(e).some((k) => !SSE_KEYS.includes(k)))) {
    fail(at(where), "`sse` must be a list of events such as { event: message_start, data: { ... } }");
  }
}

export const received: StepRules = {
  keys: ["call", "graphql", "grpc", "when", "times", "within"],
  before: nonEmptyString,
  after({ raw, node, fail, call, number }) {
    call("call");
    if ([raw.call, raw.graphql, raw.grpc].filter((x) => x !== undefined).length > 1) fail(node, "a received step takes one of `call`, `graphql` or `grpc`");
    number("times");
  },
};

export const order: StepRules = {
  keys: ["within"],
  before(c) {
    const { raw, at, fail } = c;
    const list = raw.order;
    if (!Array.isArray(list) || list.length < 2) fail(at("order"), "`order:` lists at least two calls, e.g. [\"stripe POST /v1/charges\", \"mail POST /send\"]");
    for (const item of list as unknown[]) {
      if (typeof item === "string") {
        if (!/^\S+\s+([A-Za-z]+|\*)\s+\/\S*$/.test(item) && !/^\S+\s+\/?[\w.]+\/\w+$/.test(item)) fail(at("order"), `"${item}" should be "<stub> METHOD /path" (e.g. "mail POST /send"), or "<stub> package.Service/Method" for a gRPC stub`);
        continue;
      }
      const entry = mapping(c, at("order"), item, "each `order` entry is \"<stub> METHOD /path\", { stub, call, when } or { stub, grpc, when }");
      for (const k of Object.keys(entry)) if (!["stub", "call", "grpc", "when"].includes(k)) fail(at("order"), `unknown key "${k}" in an order entry (allowed: stub, call, grpc, when)`);
      if (typeof entry.stub !== "string" || !entry.stub) fail(at("order"), "an order entry needs `stub`");
      if ((entry.call === undefined) === (entry.grpc === undefined)) fail(at("order"), "an order entry needs one of `call` (POST /path) or `grpc` (package.Service/Method)");
      if (entry.grpc !== undefined && (typeof entry.grpc !== "string" || !GRPC_METHOD.test(entry.grpc))) fail(at("order"), `an order entry's \`grpc\` is a method such as billing.v1.Billing/Charge, got ${JSON.stringify(entry.grpc)}`);
      if (entry.call !== undefined && (typeof entry.call !== "string" || !CALL.test(entry.call))) fail(at("order"), `an order entry's \`call\` must look like "POST /path", got ${JSON.stringify(entry.call)}`);
      if (entry.when === undefined) continue;
      const when = mapping(c, at("order"), entry.when, "`when` in an order entry must be a mapping");
      const keys = entry.grpc !== undefined ? GRPC_CONDITION_KEYS : HTTP_CONDITION_KEYS;
      for (const k of Object.keys(when)) if (!keys.includes(k)) fail(at("order"), `unknown key "${k}" in when (allowed: ${keys.join(", ")})`);
    }
  },
};

export const chaos: StepRules = {
  keys: ["failFirst", "errorRate", "statuses", "networkErrorRate", "latency", "seed"],
  before: nonEmptyString,
  after({ raw, at, fail }) {
    for (const k of ["errorRate", "networkErrorRate"]) {
      if (raw[k] !== undefined && !(typeof raw[k] === "number" && raw[k] >= 0 && raw[k] <= 1)) fail(at(k), `\`${k}\` must be a number between 0 and 1`);
    }
    for (const k of ["failFirst", "seed"]) if (raw[k] !== undefined && !Number.isInteger(raw[k])) fail(at(k), `\`${k}\` must be a whole number`);
    if (raw.statuses !== undefined && !(Array.isArray(raw.statuses) && raw.statuses.length > 0 && (raw.statuses.every((s) => Number.isInteger(s) && s >= 400 && s <= 599) || raw.statuses.every((s) => typeof s === "string" && /^[A-Z_]+$/i.test(s))))) {
      fail(at("statuses"), "`statuses` must be a list of 4xx/5xx codes, e.g. [503], or of gRPC statuses for a gRPC stub, e.g. [UNAVAILABLE]");
    }
    const l = raw.latency;
    if (l !== undefined && !(typeof l === "number" || (Array.isArray(l) && l.length === 2 && l.every((x) => typeof x === "number")))) fail(at("latency"), "`latency` must be milliseconds or [min, max]");
  },
};
