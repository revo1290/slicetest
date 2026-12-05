/** Protobuf bytes as JSON, and conditions on a message as the JSON they would match. */
import type * as Protobuf from "protobufjs";
import { NOT_WKT } from "./grpc-encode.js";
import { FLOAT, int64, INT64, jsonName, label, UINT64, wkt, WRAPPERS } from "./grpc-fields.js";
import { asType, type Field, isEnum, isType, type Type } from "./grpc-protobuf.js";
import type { MessageType } from "./grpc-types.js";
import { checkWire } from "./grpc-wire-check.js";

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
