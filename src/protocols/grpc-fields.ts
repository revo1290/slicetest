/** What turning a message into JSON and back, and checking its bytes, have in common: names, number kinds, paths. */
import { typeName } from "./grpc.js";
import { type Field, type Type } from "./grpc-protobuf.js";

export const INT64 = new Set(["int64", "sint64", "sfixed64"]);

export const UINT64 = new Set(["uint64", "fixed64"]);

export const FLOAT = new Set(["float", "double"]);

export const WRAPPERS: Record<string, string> = {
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

export function wkt(type: Type) {
  const full = typeName(type);
  return full.startsWith("google.protobuf.") ? full.slice("google.protobuf.".length) : undefined;
}

/** Not `Field.jsonName`: protobufjs 7 doesn't have it. protoc's rule: `json_name`, else lowerCamelCase of the name. */
export function jsonName(field: Field): string {
  const set = field.options?.json_name;
  return typeof set === "string" ? set : field.name.replace(/_+([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

export const join = (at: string, key: string | number) => (at ? `${at}.${key}` : String(key));

export const label = (at: string) => (at ? `${at}: ` : "");

/** A 64-bit integer as a number when it is exact as one, else as a string. Not proto3 JSON's string: tests write `amount: 1200`. */
export function int64(v: unknown) {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : String(v);
}
