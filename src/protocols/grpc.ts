/**
 * gRPC on top of `.proto` files: loading them (protobufjs, an optional peer dependency), turning messages
 * written as JSON into protobuf and back while checking them against their types, the wire format's
 * framing and the status codes. The stub server (stub.ts) and the client to the app (grpc-client.ts) use it.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import type * as Protobuf from "protobufjs";

type Root = Protobuf.Root;
type Type = Protobuf.Type;
type Field = Protobuf.Field;
type Enum = Protobuf.Enum;

export const GRPC_STATUS = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
} as const;

/** A gRPC status by name (`"UNAVAILABLE"`) or code (`14`). */
export type GrpcStatusName = keyof typeof GRPC_STATUS;
export type GrpcStatus = GrpcStatusName | number;

const NAMES = Object.fromEntries(Object.entries(GRPC_STATUS).map(([k, v]) => [v, k])) as Record<number, GrpcStatusName>;

/** The code of a status given by name (any case) or number; throws for anything else. */
export function statusCode(status: unknown, where = "status"): number {
  if (typeof status === "number" && Number.isInteger(status) && status >= 0 && status <= 16) return status;
  if (typeof status === "string") {
    const key = status.trim().toUpperCase();
    if (key in GRPC_STATUS) return GRPC_STATUS[key as GrpcStatusName];
    if (/^\d+$/.test(key)) return statusCode(Number(key), where);
  }
  throw new Error(`slicetest: ${where} must be a gRPC status such as UNAVAILABLE or NOT_FOUND (or its code, 0–16), got ${JSON.stringify(status)}. Statuses: ${Object.keys(GRPC_STATUS).join(", ")}`);
}

/** `14` → `UNAVAILABLE`; a code outside the table as its number. */
export function statusName(code: number): string {
  return NAMES[code] ?? String(code);
}

/** `billing.v1.Payment`: a protobufjs type's full name without its leading dot. */
export function typeName(type: { fullName: string }) {
  return type.fullName.replace(/^\./, "");
}

/** One method of a service in the loaded files, keyed `package.Service/Method`. */
/** A message type of the loaded files: protobufjs's `Type` inside, opaque in the declarations so they don't need protobufjs. */
export interface MessageType {
  readonly fullName: string;
  readonly name: string;
}

const asType = (t: MessageType) => t as unknown as Type;

export interface GrpcMethod {
  key: string;
  service: string;
  name: string;
  input: MessageType;
  output: MessageType;
  clientStreaming: boolean;
  serverStreaming: boolean;
  deprecated: boolean;
}

let protobuf: typeof Protobuf | undefined;

async function loadProtobuf(): Promise<typeof Protobuf> {
  if (protobuf) return protobuf;
  try {
    const mod = (await import("protobufjs")) as unknown as { default?: typeof Protobuf } & typeof Protobuf;
    protobuf = mod.default ?? mod;
  } catch (e) {
    throw new Error(`slicetest: gRPC needs protobufjs to read .proto files: npm i -D protobufjs (${(e as Error).message})`);
  }
  return protobuf;
}

/** The services of one or more `.proto` files, with their imports resolved. */
export class ProtoSchema {
  readonly methods = new Map<string, GrpcMethod>();

  private constructor(
    root: Root,
    /** As the config names them, for messages. */
    readonly label: string,
  ) {
    for (const service of allServices(root)) {
      const name = typeName(service);
      for (const m of service.methodsArray) {
        m.resolve();
        const key = `${name}/${m.name}`;
        this.methods.set(key, {
          key,
          service: name,
          name: m.name,
          input: m.resolvedRequestType!,
          output: m.resolvedResponseType!,
          clientStreaming: !!m.requestStream,
          serverStreaming: !!m.responseStream,
          deprecated: (m.options as Record<string, unknown> | undefined)?.deprecated === true,
        });
      }
    }
  }

  /**
   * `files` and `include` are relative to `root`. An import is looked up next to the file that imports it,
   * then in each `include` directory, then in `root`, like `protoc -I`; `google/protobuf/*` comes with protobufjs.
   */
  static async load(files: string[], include: string[], root: string, where: string): Promise<ProtoSchema> {
    const pb = await loadProtobuf();
    const pbRoot = new pb.Root();
    const dirs = [...include.map((d) => path.resolve(root, d)), root];
    const missing: string[] = [];
    pbRoot.resolvePath = (origin, target) => {
      if (path.isAbsolute(target)) return target;
      const candidates = [...(origin ? [path.resolve(path.dirname(origin), target)] : []), ...dirs.map((d) => path.resolve(d, target))];
      const found = candidates.find((c) => existsSync(c));
      if (!found && origin) missing.push(`${target} (imported by ${path.relative(root, origin) || origin})`);
      return found ?? candidates[0]!;
    };
    const absolute = files.map((f) => path.resolve(root, f));
    for (const f of absolute) if (!existsSync(f)) throw new Error(`slicetest: ${where}: can't read ${f}`);
    try {
      await pbRoot.load(absolute, { keepCase: true });
      pbRoot.resolveAll();
    } catch (e) {
      const hint = missing.length ? `\ncan't find ${missing.join(", ")}: add the directory that holds it to ${where.replace(/\.proto$/, "")}.include` : "";
      throw new Error(`slicetest: ${where}: couldn't load ${files.join(", ")}: ${(e as Error).message}${hint}`);
    }
    const schema = new ProtoSchema(pbRoot, files.join(", "));
    if (schema.methods.size === 0) throw new Error(`slicetest: ${where}: ${files.join(", ")} define no service`);
    return schema;
  }

  /** The method for `package.Service/Method` (a leading `/` is allowed). */
  method(key: string) {
    return this.methods.get(key.replace(/^\//, ""));
  }

  /** The method nearest to `key` by name, for a call to one the files don't have. */
  closest(key: string) {
    let best: { key: string; d: number } | undefined;
    for (const k of this.methods.keys()) {
      const d = distance(k.toLowerCase(), key.replace(/^\//, "").toLowerCase());
      if (!best || d < best.d) best = { key: k, d };
    }
    return best?.key;
  }

  /** Throws, naming the closest method, unless `key` is a method of the files. */
  require(key: string, where: string): GrpcMethod {
    const m = this.method(key);
    if (m) return m;
    if (!/^[\w.]+\/\w+$/.test(key.replace(/^\//, ""))) throw new Error(`slicetest: ${where}: a gRPC method is written package.Service/Method, e.g. ${[...this.methods.keys()][0]}; got ${JSON.stringify(key)}`);
    const near = this.closest(key);
    throw new Error(`slicetest: ${where}: ${key} is not a method in ${this.label}${near ? ` (closest: ${near})` : ""}. Methods: ${[...this.methods.keys()].join(", ")}`);
  }
}

function allServices(ns: Protobuf.NamespaceBase): Protobuf.Service[] {
  const out: Protobuf.Service[] = [];
  for (const nested of ns.nestedArray) {
    if (protobuf && nested instanceof protobuf.Service) out.push(nested);
    if ("nestedArray" in nested) out.push(...allServices(nested as Protobuf.NamespaceBase));
  }
  return out;
}

// --- JSON → protobuf ----------------------------------------------------------------------------

const INT32 = new Set(["int32", "sint32", "sfixed32"]);
const UINT32 = new Set(["uint32", "fixed32"]);
const INT64 = new Set(["int64", "sint64", "sfixed64"]);
const UINT64 = new Set(["uint64", "fixed64"]);
const FLOAT = new Set(["float", "double"]);
const WRAPPERS: Record<string, string> = {
  DoubleValue: "double",
  FloatValue: "float",
  Int64Value: "int64",
  UInt64Value: "uint64",
  Int32Value: "int32",
  UInt32Value: "uint32",
  BoolValue: "bool",
  StringValue: "string",
  BytesValue: "bytes",
};

function wkt(type: Type) {
  const full = typeName(type);
  return full.startsWith("google.protobuf.") ? full.slice("google.protobuf.".length) : undefined;
}

/** Not `Field.jsonName`: protobufjs 7 doesn't have it. protoc's rule: `json_name`, else lowerCamelCase of the name. */
function jsonName(field: Field): string {
  const set = field.options?.json_name;
  return typeof set === "string" ? set : field.name.replace(/_+([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function isEnum(t: unknown): t is Enum {
  return !!protobuf && t instanceof protobuf.Enum;
}

function isType(t: unknown): t is Type {
  return !!protobuf && t instanceof protobuf.Type;
}

const show = (v: unknown) => {
  const s = v === undefined ? "nothing" : JSON.stringify(v);
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
};

/**
 * A message written as JSON (the proto3 JSON mapping: field names as in the .proto or in lowerCamelCase,
 * 64-bit integers as numbers or strings, enums by name, bytes as base64, well-known types in their JSON
 * forms) checked against `type`, as the plain object protobufjs encodes. Every problem is listed with its path.
 */
export function fromJson(message: MessageType, value: unknown, at = ""): { value: Record<string, unknown>; problems: string[] } {
  const type = asType(message);
  const problems: string[] = [];
  const out = messageFromJson(type, value, at, problems, new Set());
  return { value: (out ?? {}) as Record<string, unknown>, problems };
}

const join = (at: string, key: string | number) => (at ? `${at}.${key}` : String(key));
const label = (at: string) => (at ? `${at}: ` : "");

function messageFromJson(type: Type, value: unknown, at: string, problems: string[], seen: Set<unknown>): unknown {
  const known = wkt(type);
  if (known) {
    const special = wktFromJson(known, type, value, at, problems, seen);
    if (special !== NOT_WKT) return special;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    problems.push(`${label(at)}expected a ${type.name} message (an object), got ${show(value)}`);
    return undefined;
  }
  if (seen.has(value)) {
    problems.push(`${label(at)}the value refers to itself`);
    return undefined;
  }
  seen.add(value);
  const out: Record<string, unknown> = {};
  const byName = new Map<string, Field>();
  for (const f of type.fieldsArray) {
    byName.set(f.name, f);
    byName.set(jsonName(f), f);
  }
  const oneofs = new Map<string, string[]>();
  for (const [key, v] of Object.entries(value)) {
    const field = byName.get(key);
    const where = join(at, key);
    if (!field) {
      problems.push(`${where}: ${typeName(type)} has no field ${key} (fields: ${type.fieldsArray.map((f) => f.name).join(", ") || "none"})`);
      continue;
    }
    if (v === null && !(isType(field.resolvedType) && wkt(field.resolvedType) === "Value")) continue;
    if (field.partOf && !field.options?.proto3_optional) oneofs.set(field.partOf.name, [...(oneofs.get(field.partOf.name) ?? []), key]);
    out[field.name] = fieldFromJson(field, v, where, problems, seen);
  }
  for (const [name, set] of oneofs) if (set.length > 1) problems.push(`${label(at)}only one of ${set.join(", ")} can be set (oneof ${name})`);
  seen.delete(value);
  return out;
}

function fieldFromJson(field: Field, v: unknown, at: string, problems: string[], seen: Set<unknown>): unknown {
  if (field.map) {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      problems.push(`${at}: expected a map (an object), got ${show(v)}`);
      return undefined;
    }
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const keyType = (field as unknown as Protobuf.MapField).keyType;
      const where = join(at, k);
      if (keyType === "bool" ? k !== "true" && k !== "false" : keyType !== "string" && !/^-?\d+$/.test(k)) {
        problems.push(`${where}: a map key must be ${keyType === "bool" ? "true or false" : `an integer (${keyType})`}, got ${JSON.stringify(k)}`);
        continue;
      }
      out[k] = singleFromJson(field, x, where, problems, seen);
    }
    return out;
  }
  if (field.repeated) {
    if (!Array.isArray(v)) {
      problems.push(`${at}: expected a list (repeated ${field.type}), got ${show(v)}`);
      return undefined;
    }
    return v.map((x, i) => singleFromJson(field, x, join(at, i), problems, seen));
  }
  return singleFromJson(field, v, at, problems, seen);
}

function singleFromJson(field: Field, v: unknown, at: string, problems: string[], seen: Set<unknown>): unknown {
  const t = field.resolvedType;
  if (isType(t)) return messageFromJson(t, v, at, problems, seen);
  if (isEnum(t)) return enumFromJson(t, v, at, problems);
  return scalarFromJson(field.type, v, at, problems);
}

function enumFromJson(e: Enum, v: unknown, at: string, problems: string[]): unknown {
  if (typeof v === "string" && v in e.values) return e.values[v];
  if (typeof v === "number" && Number.isInteger(v) && v in e.valuesById) return v;
  problems.push(`${at}: ${show(v)} isn't a value of ${typeName(e)} (${Object.keys(e.values).join(", ")})`);
  return undefined;
}

const LIMITS = { int32: [-(2n ** 31n), 2n ** 31n - 1n], uint32: [0n, 2n ** 32n - 1n], int64: [-(2n ** 63n), 2n ** 63n - 1n], uint64: [0n, 2n ** 64n - 1n] } as const;

function scalarFromJson(type: string, v: unknown, at: string, problems: string[]): unknown {
  const integer = (kind: keyof typeof LIMITS) => {
    const ok = (typeof v === "number" && Number.isInteger(v)) || (typeof v === "string" && /^-?\d+$/.test(v.trim()));
    if (!ok) {
      problems.push(`${at}: expected an integer (${type}), got ${show(v)}`);
      return undefined;
    }
    const big = BigInt(typeof v === "number" ? v : (v as string).trim());
    const [min, max] = LIMITS[kind];
    if (big < min || big > max) {
      problems.push(`${at}: ${show(v)} is out of range for ${type} (${min} to ${max})`);
      return undefined;
    }
    if (typeof v === "number" && !Number.isSafeInteger(v)) problems.push(`${at}: ${v} is past what a JSON number holds exactly; write it as a string ("${big}")`);
    return kind === "int64" || kind === "uint64" ? big.toString() : Number(big);
  };
  if (INT32.has(type)) return integer("int32");
  if (UINT32.has(type)) return integer("uint32");
  if (INT64.has(type)) return integer("int64");
  if (UINT64.has(type)) return integer("uint64");
  if (FLOAT.has(type)) {
    if (typeof v === "number") return v;
    if (typeof v === "string" && ["NaN", "Infinity", "-Infinity"].includes(v)) return Number(v);
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
    problems.push(`${at}: expected a number (${type}), got ${show(v)}`);
    return undefined;
  }
  if (type === "bool") {
    if (typeof v === "boolean") return v;
    problems.push(`${at}: expected true or false (bool), got ${show(v)}`);
    return undefined;
  }
  if (type === "string") {
    if (typeof v === "string") return v;
    problems.push(`${at}: expected a string, got ${show(v)}`);
    return undefined;
  }
  if (type === "bytes") {
    if (typeof v === "string" && /^[A-Za-z0-9+/\-_]*={0,2}$/.test(v)) return Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    problems.push(`${at}: expected base64 text (bytes), got ${show(v)}`);
    return undefined;
  }
  problems.push(`${at}: unsupported field type ${type}`);
  return undefined;
}

const NOT_WKT = Symbol("not a well-known type");

function wktFromJson(name: string, type: Type, v: unknown, at: string, problems: string[], seen: Set<unknown>): unknown {
  const bad = (expected: string) => {
    problems.push(`${label(at)}expected ${expected} (google.protobuf.${name}), got ${show(v)}`);
    return undefined;
  };
  if (name in WRAPPERS) {
    const inner = scalarFromJson(WRAPPERS[name]!, v, at, problems);
    return inner === undefined ? undefined : { value: inner };
  }
  switch (name) {
    case "Timestamp": {
      const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(v) : null;
      const ms = m ? Date.parse(`${m[1]}${m[3]}`) : NaN;
      if (!m || Number.isNaN(ms)) return bad('an RFC 3339 time such as "2026-01-02T03:04:05Z"');
      return { seconds: String(Math.floor(ms / 1000)), nanos: m[2] ? Number(m[2].slice(1).padEnd(9, "0")) : 0 };
    }
    case "Duration": {
      const m = typeof v === "string" ? /^(-)?(\d+)(?:\.(\d{1,9}))?s$/.exec(v) : null;
      if (!m) return bad('a duration in seconds such as "1.5s"');
      const sign = m[1] ? -1 : 1;
      return { seconds: String(sign * Number(m[2])), nanos: sign * Number((m[3] ?? "").padEnd(9, "0") || 0) };
    }
    case "Empty":
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length) return bad("{}");
      return {};
    case "FieldMask":
      if (typeof v !== "string") return bad('paths separated by commas, such as "name,address.city"');
      return { paths: v ? v.split(",").map((p) => p.trim().replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)) : [] };
    case "Struct":
      if (!v || typeof v !== "object" || Array.isArray(v)) return bad("an object");
      return { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, valueFromJson(x)])) };
    case "Value":
      return valueFromJson(v);
    case "ListValue":
      if (!Array.isArray(v)) return bad("a list");
      return { values: v.map(valueFromJson) };
    case "Any": {
      if (!v || typeof v !== "object" || Array.isArray(v) || typeof (v as { "@type"?: unknown })["@type"] !== "string") return bad('an object with "@type", such as { "@type": "type.googleapis.com/pkg.Msg", ... }');
      const { "@type": url, ...rest } = v as Record<string, unknown> & { "@type": string };
      const innerName = url.slice(url.lastIndexOf("/") + 1);
      let inner: Type | undefined;
      try {
        inner = type.root.lookupType(innerName);
      } catch {
        inner = undefined;
      }
      if (!inner) {
        problems.push(`${join(at, "@type")}: ${innerName} isn't a message type in the loaded .proto files`);
        return undefined;
      }
      const body = wkt(inner) && "value" in rest && Object.keys(rest).length === 1 ? rest.value : rest;
      const before = problems.length;
      const plain = messageFromJson(inner, body, at, problems, seen);
      if (problems.length > before) return undefined;
      return { type_url: url, value: inner.encode(inner.fromObject(plain as Record<string, unknown>)).finish() };
    }
  }
  return NOT_WKT;
}

function valueFromJson(v: unknown): unknown {
  if (v === null || v === undefined) return { nullValue: 0 };
  if (typeof v === "number") return { numberValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (Array.isArray(v)) return { listValue: { values: v.map(valueFromJson) } };
  return { structValue: { fields: Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, valueFromJson(x)])) } };
}

/** `json` as protobuf bytes; throws listing what doesn't fit `type`. */
export function encodeJson(message: MessageType, json: unknown, where: string): Uint8Array {
  const type = asType(message);
  const { value, problems } = fromJson(type, json ?? {});
  if (problems.length) throw new Error(`slicetest: ${where} doesn't match ${typeName(type)}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return type.encode(type.fromObject(value)).finish();
}

// --- protobuf → JSON ----------------------------------------------------------------------------

/**
 * Protobuf bytes as JSON, with what doesn't fit `type` listed (unknown field numbers, wrong wire types, unnamed
 * enum numbers, invalid UTF-8). Unset fields come with their defaults (0, "", false, the first enum value, [], {}),
 * except message fields, oneof members and `optional` fields, which are left out.
 */
export function decodeMessage(message: MessageType, bytes: Uint8Array, at = ""): { json?: Record<string, unknown>; problems: string[] } {
  const type = asType(message);
  const problems: string[] = [];
  try {
    checkWire(type, bytes, at, problems);
  } catch (e) {
    problems.push(`${label(at)}not a valid protobuf message: ${(e as Error).message}`);
    return { problems };
  }
  let decoded: Protobuf.Message;
  try {
    decoded = type.decode(bytes);
  } catch (e) {
    // protobufjs refuses what checkWire already reported (bad UTF-8): one line for it is enough.
    if (problems.length === 0) problems.push(`${label(at)}not a valid ${type.name} message: ${(e as Error).message}`);
    return { problems };
  }
  const obj = type.toObject(decoded, { longs: String, enums: Number, bytes: String, defaults: true, arrays: true, objects: true, oneofs: true });
  return { json: messageToJson(type, obj) as Record<string, unknown>, problems };
}

function messageToJson(type: Type, obj: Record<string, unknown>): unknown {
  const known = wkt(type);
  if (known) {
    const special = wktToJson(known, type, obj);
    if (special !== NOT_WKT) return special;
  }
  const out: Record<string, unknown> = {};
  for (const field of type.fieldsArray) {
    const v = obj[field.name];
    if (v === undefined || v === null) continue;
    out[jsonName(field)] = field.map
      ? Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, singleToJson(field, x)]))
      : field.repeated
        ? (v as unknown[]).map((x) => singleToJson(field, x))
        : singleToJson(field, v);
  }
  return out;
}

function singleToJson(field: Field, v: unknown): unknown {
  const t = field.resolvedType;
  if (isType(t)) return messageToJson(t, v as Record<string, unknown>);
  if (isEnum(t)) return t.valuesById[v as number] ?? v;
  if (INT64.has(field.type) || UINT64.has(field.type)) return int64(v);
  if (FLOAT.has(field.type) && typeof v === "number" && !Number.isFinite(v)) return String(v);
  return v;
}

/**
 * A condition in the shape of decoded JSON, as calls are recorded: camelCase names, enum names, 64-bit integers as
 * numbers while exact. Matchers and anything the type doesn't know stay as written (the .proto check reports those).
 */
export function conditionToJson(message: MessageType, value: unknown): unknown {
  const type = asType(message);
  if (!value || typeof value !== "object" || Array.isArray(value) || wkt(type) || isMatcherLike(value)) return value;
  const byName = new Map<string, Field>();
  for (const f of type.fieldsArray) {
    byName.set(f.name, f);
    byName.set(jsonName(f), f);
  }
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const field = byName.get(k);
      if (!field) return [k, v];
      const one = (x: unknown) => singleCondition(field, x);
      const out = field.map && v && typeof v === "object" && !Array.isArray(v) && !isMatcherLike(v)
        ? Object.fromEntries(Object.entries(v).map(([mk, x]) => [mk, one(x)]))
        : field.repeated && Array.isArray(v)
          ? v.map(one)
          : one(v);
      return [jsonName(field), out];
    }),
  );
}

function singleCondition(field: Field, v: unknown): unknown {
  const t = field.resolvedType;
  if (isType(t)) return conditionToJson(t, v);
  if (isEnum(t) && typeof v === "number") return t.valuesById[v] ?? v;
  if ((INT64.has(field.type) || UINT64.has(field.type)) && typeof v === "string" && /^-?\d+$/.test(v)) return int64(v);
  return v;
}

/** Asymmetric matchers (`expect.any()`) and regexes are conditions of their own, not messages. */
function isMatcherLike(v: object) {
  return v instanceof RegExp || typeof (v as { asymmetricMatch?: unknown }).asymmetricMatch === "function";
}

/** A 64-bit integer as a number when it is exact as one, else as a string. Not proto3 JSON's string: tests write `amount: 1200`. */
function int64(v: unknown) {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : String(v);
}

function wktToJson(name: string, type: Type, obj: Record<string, unknown>): unknown {
  if (name in WRAPPERS) {
    const f = type.fields.value!;
    return singleToJson(f, obj.value);
  }
  switch (name) {
    case "Timestamp": {
      const ms = Number(obj.seconds ?? 0) * 1000;
      const nanos = Number(obj.nanos ?? 0);
      const iso = new Date(ms).toISOString().replace(/\.\d{3}Z$/, "");
      return `${iso}${nanos ? `.${String(nanos).padStart(9, "0").replace(/0+$/, "")}` : ""}Z`;
    }
    case "Duration": {
      const s = BigInt(String(obj.seconds ?? 0));
      const n = Number(obj.nanos ?? 0);
      const neg = s < 0n || n < 0;
      const frac = n ? `.${String(Math.abs(n)).padStart(9, "0").replace(/0+$/, "")}` : "";
      return `${neg ? "-" : ""}${(s < 0n ? -s : s).toString()}${frac}s`;
    }
    case "Empty":
      return {};
    case "FieldMask":
      return ((obj.paths as string[] | undefined) ?? []).map((p) => p.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())).join(",");
    case "Struct":
      return valueToJson({ kind: "structValue", structValue: obj });
    case "Value":
      return valueToJson(obj);
    case "ListValue":
      return ((obj.values as Record<string, unknown>[] | undefined) ?? []).map(valueToJson);
    case "Any": {
      const url = String(obj.type_url ?? "");
      let inner: Type | undefined;
      try {
        inner = type.root.lookupType(url.slice(url.lastIndexOf("/") + 1));
      } catch {
        inner = undefined;
      }
      if (!inner) return { "@type": url, value: obj.value };
      const decoded = decodeMessage(inner, Buffer.from(String(obj.value ?? ""), "base64")).json ?? {};
      return wkt(inner) ? { "@type": url, value: decoded } : { "@type": url, ...decoded };
    }
  }
  return NOT_WKT;
}

function valueToJson(v: Record<string, unknown> | undefined): unknown {
  switch (v?.kind) {
    case "structValue":
      return Object.fromEntries(Object.entries(((v.structValue as { fields?: Record<string, Record<string, unknown>> }).fields) ?? {}).map(([k, x]) => [k, valueToJson(x)]));
    case "listValue":
      return ((v.listValue as { values?: Record<string, unknown>[] }).values ?? []).map(valueToJson);
    case "stringValue":
    case "numberValue":
    case "boolValue":
      return v[v.kind];
    default:
      return null;
  }
}

const WIRE = ["varint", "64-bit", "length-delimited", "group start", "group end", "32-bit"];
const VARINT = new Set(["int32", "int64", "uint32", "uint64", "sint32", "sint64", "bool"]);
const FIXED64 = new Set(["fixed64", "sfixed64", "double"]);
const FIXED32 = new Set(["fixed32", "sfixed32", "float"]);

/** Wire type a field's single value is written with. */
function wireOf(field: Field): number {
  if (isType(field.resolvedType)) return 2;
  if (isEnum(field.resolvedType) || VARINT.has(field.type)) return 0;
  if (FIXED64.has(field.type)) return 1;
  if (FIXED32.has(field.type)) return 5;
  return 2;
}

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  get done() {
    return this.pos >= this.buf.length;
  }
  varint(): bigint {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (this.pos >= this.buf.length) throw new Error("a varint runs past the end");
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
    }
    throw new Error("a varint is longer than 10 bytes");
  }
  take(n: number): Uint8Array {
    if (this.pos + n > this.buf.length) throw new Error(`a field claims ${n} bytes, ${this.buf.length - this.pos} are left`);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  skip(wire: number, field: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.take(8);
    else if (wire === 2) this.take(Number(this.varint()));
    else if (wire === 5) this.take(4);
    else if (wire === 3) {
      for (;;) {
        const tag = Number(this.varint());
        if ((tag & 7) === 4) {
          if (tag >>> 3 !== field) throw new Error(`group ${field} ends with the end of group ${tag >>> 3}`);
          return;
        }
        this.skip(tag & 7, tag >>> 3);
      }
    } else throw new Error(`wire type ${wire} isn't valid`);
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function checkWire(type: Type, bytes: Uint8Array, at: string, problems: string[]) {
  const r = new Reader(bytes);
  const name = typeName(type);
  while (!r.done) {
    const tag = Number(r.varint());
    const no = tag >>> 3;
    const wire = tag & 7;
    if (no === 0) throw new Error("field number 0");
    const field = type.fieldsById[no];
    if (!field) {
      problems.push(`${label(at)}field number ${no} (${WIRE[wire] ?? `wire type ${wire}`}) isn't in ${name}`);
      r.skip(wire, no);
      continue;
    }
    const where = join(at, jsonName(field));
    const expected = field.map ? 2 : wireOf(field);
    const packable = field.repeated && !field.map && expected !== 2;
    if (wire !== expected && !(packable && wire === 2)) {
      problems.push(`${where}: sent as ${WIRE[wire] ?? `wire type ${wire}`}, but ${field.type} is ${WIRE[expected]}`);
      r.skip(wire, no);
      continue;
    }
    if (packable && wire === 2) {
      const inner = new Reader(r.take(Number(r.varint())));
      while (!inner.done) {
        const start = inner.pos;
        inner.skip(expected, no);
        if (expected === 0) checkEnum(field, new Reader(inner.buf.subarray(start, inner.pos)).varint(), where, problems);
      }
      continue;
    }
    if (field.map) {
      checkMapEntry(field as unknown as Protobuf.MapField, r.take(Number(r.varint())), where, problems);
      continue;
    }
    if (wire === 0) {
      checkEnum(field, r.varint(), where, problems);
      continue;
    }
    if (wire !== 2) {
      r.skip(wire, no);
      continue;
    }
    const data = r.take(Number(r.varint()));
    if (isType(field.resolvedType)) checkWire(field.resolvedType, data, field.repeated ? join(where, "*") : where, problems);
    else if (field.type === "string") checkUtf8(data, where, problems);
  }
}

function checkEnum(field: Field, value: bigint, at: string, problems: string[]) {
  const e = field.resolvedType;
  if (!isEnum(e)) return;
  const n = Number(BigInt.asIntN(32, value));
  if (!(n in e.valuesById)) problems.push(`${at}: ${n} isn't a value of ${typeName(e)} (${Object.entries(e.values).map(([k, v]) => `${k} = ${v}`).join(", ")})`);
}

function checkUtf8(data: Uint8Array, at: string, problems: string[]) {
  try {
    utf8.decode(data);
  } catch {
    problems.push(`${at}: a string field holds bytes that aren't UTF-8`);
  }
}

function checkMapEntry(field: Protobuf.MapField, bytes: Uint8Array, at: string, problems: string[]) {
  const r = new Reader(bytes);
  while (!r.done) {
    const tag = Number(r.varint());
    const no = tag >>> 3;
    const wire = tag & 7;
    if (no !== 1 && no !== 2) {
      problems.push(`${at}: a map entry has field number ${no}; entries have 1 (key) and 2 (value)`);
      r.skip(wire, no);
      continue;
    }
    if (no === 2 && isType(field.resolvedType)) {
      if (wire !== 2) throw new Error(`map value of ${at} isn't length-delimited`);
      checkWire(field.resolvedType, r.take(Number(r.varint())), join(at, "*"), problems);
      continue;
    }
    if (no === 2 && wire === 0) {
      checkEnum(field as unknown as Field, r.varint(), join(at, "*"), problems);
      continue;
    }
    if (wire === 2 && ((no === 1 && field.keyType === "string") || (no === 2 && field.type === "string"))) {
      checkUtf8(r.take(Number(r.varint())), at, problems);
      continue;
    }
    r.skip(wire, no);
  }
}

// --- framing ------------------------------------------------------------------------------------

/** One length-prefixed message, uncompressed. */
export function frame(message: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(message.length, 1);
  return Buffer.concat([head, message]);
}

/** The messages in a request or response body; compressed ones are inflated with `encoding` (gzip, deflate). */
export function unframe(body: Buffer, encoding?: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  let pos = 0;
  while (pos < body.length) {
    if (pos + 5 > body.length) throw new Error(`a message frame is cut short (${body.length - pos} of 5 header bytes)`);
    const compressed = body[pos]!;
    const len = body.readUInt32BE(pos + 1);
    if (pos + 5 + len > body.length) throw new Error(`a message frame claims ${len} bytes, ${body.length - pos - 5} arrived`);
    let msg: Uint8Array = body.subarray(pos + 5, pos + 5 + len);
    if (compressed) {
      const enc = (encoding ?? "identity").toLowerCase();
      if (enc === "gzip") msg = gunzipSync(msg);
      else if (enc === "deflate") msg = inflateSync(msg);
      else throw new Error(`a message is compressed with ${enc}, which slicetest can't read (it reads gzip and deflate)`);
    }
    out.push(msg);
    pos += 5 + len;
  }
  return out;
}

/** gRPC percent-encodes `grpc-message`. */
export function encodeStatusMessage(s: string) {
  return s.replace(/[^\x20-\x24\x26-\x7e]/gu, (c) => [...Buffer.from(c, "utf8")].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""));
}

export function decodeStatusMessage(s: string | undefined) {
  if (!s) return "";
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** HTTP/2 headers as metadata: pseudo-headers and transport headers left out, `-bin` values kept as sent (base64). */
export function metadataOf(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const skip = new Set(["content-type", "te", "grpc-encoding", "grpc-accept-encoding", "grpc-timeout", "user-agent", "grpc-status", "grpc-message", "grpc-status-details-bin", "content-length", "accept-encoding"]);
  return Object.fromEntries(
    Object.entries(headers).flatMap(([k, v]) => (k.startsWith(":") || skip.has(k) || v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : String(v)]])),
  );
}

/** Levenshtein distance. */
function distance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length]!;
}

// --- reports ------------------------------------------------------------------------------------

/**
 * Which of the app's gRPC methods the scenarios called, and with which statuses (`hits` holds `method STATUS`).
 * A method counts as covered when any scenario called it.
 */
export function formatGrpcCoverage(schema: ProtoSchema, hits: Set<string>) {
  const methods = [...schema.methods.keys()];
  const seen = new Map(methods.map((m) => [m, [...hits].filter((h) => h.startsWith(`${m} `)).map((h) => h.slice(m.length + 1)).sort()]));
  const covered = methods.filter((m) => seen.get(m)!.length > 0).length;
  const percent = methods.length ? Math.round((covered / methods.length) * 100) : 100;
  const width = Math.max(0, ...methods.map((m) => m.length));
  const lines = methods.map((m) => `  ${m.padEnd(width)}  ${seen.get(m)!.length ? `✓ ${seen.get(m)!.join(", ")}` : "✗"}`);
  const markdown = [
    `### slicetest: gRPC coverage ${percent}%`,
    "",
    `${covered} of ${methods.length} methods in \`${schema.label}\` were called by a scenario.`,
    "",
    "| Method | Statuses |",
    "|---|---|",
    ...methods.map((m) => `| \`${m}\` | ${seen.get(m)!.length ? `✅ ${seen.get(m)!.join(", ")}` : "❌"} |`),
    "",
  ].join("\n");
  return { covered, total: methods.length, percent, markdown, text: `slicetest: gRPC coverage (${schema.label}): ${covered}/${methods.length} methods (${percent}%)\n${lines.join("\n")}` };
}

/** The methods of a gRPC stub's service the app called, deprecated ones marked. */
export function formatGrpcUsage(name: string, schema: ProtoSchema, used: Set<string>) {
  const all = [...schema.methods.values()];
  const methods = all.filter((m) => used.has(m.key));
  const deprecated = methods.filter((m) => m.deprecated);
  const width = Math.max(0, ...methods.map((m) => m.key.length));
  const text = [
    `slicetest: the app used ${methods.length} of ${all.length} methods of ${name} (${schema.label})${deprecated.length ? `, ${deprecated.length} deprecated` : ""}`,
    ...methods.map((m) => `  ${m.deprecated ? `${m.key.padEnd(width)}  ⚠ deprecated` : m.key}`),
  ].join("\n");
  const markdown = [
    `### slicetest: ${name} API usage`,
    "",
    `The app called ${methods.length} of ${all.length} methods in \`${schema.label}\`${deprecated.length ? `, **${deprecated.length} deprecated**` : ""}.`,
    "",
    ...methods.map((m) => `- \`${m.key}\`${m.deprecated ? " ⚠️ deprecated" : ""}`),
    "",
  ].join("\n");
  return { text, markdown, deprecated: deprecated.map((m) => m.key) };
}
