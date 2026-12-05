/** Messages written as JSON, checked against their `.proto` types and turned into protobuf. */
import type * as Protobuf from "protobufjs";
import { typeName } from "./grpc.js";
import { FLOAT, INT64, join, jsonName, label, UINT64, wkt, WRAPPERS } from "./grpc-fields.js";
import { asType, type Enum, type Field, isEnum, isType, type Type } from "./grpc-protobuf.js";
import type { MessageType } from "./grpc-types.js";

const INT32 = new Set(["int32", "sint32", "sfixed32"]);

const UINT32 = new Set(["uint32", "fixed32"]);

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

export const NOT_WKT = Symbol("not a well-known type");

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
