/** What is wrong with protobuf bytes against a type, found by reading the wire format: unknown fields, wrong wire types, invalid UTF-8. */
import type * as Protobuf from "protobufjs";
import { typeName } from "./grpc.js";
import { join, jsonName, label } from "./grpc-fields.js";
import { type Field, isEnum, isType, type Type } from "./grpc-protobuf.js";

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

export function checkWire(type: Type, bytes: Uint8Array, at: string, problems: string[]) {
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
