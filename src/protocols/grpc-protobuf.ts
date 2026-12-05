/** protobufjs, an optional peer dependency, loaded when the first `.proto` file is read, and what it says a thing is. */
import type * as Protobuf from "protobufjs";
import type { MessageType } from "./grpc-types.js";

export type Root = Protobuf.Root;

export type Type = Protobuf.Type;

export type Field = Protobuf.Field;

export type Enum = Protobuf.Enum;

export const asType = (t: MessageType) => t as unknown as Type;

let protobuf: typeof Protobuf | undefined;

export async function loadProtobuf(): Promise<typeof Protobuf> {
  if (protobuf) return protobuf;
  try {
    const mod = (await import("protobufjs")) as unknown as { default?: typeof Protobuf } & typeof Protobuf;
    protobuf = mod.default ?? mod;
  } catch (e) {
    throw new Error(`slicetest: gRPC needs protobufjs to read .proto files: npm i -D protobufjs (${(e as Error).message})`);
  }
  return protobuf;
}

export function allServices(ns: Protobuf.NamespaceBase): Protobuf.Service[] {
  const out: Protobuf.Service[] = [];
  for (const nested of ns.nestedArray) {
    if (protobuf && nested instanceof protobuf.Service) out.push(nested);
    if ("nestedArray" in nested) out.push(...allServices(nested as Protobuf.NamespaceBase));
  }
  return out;
}

export function isEnum(t: unknown): t is Enum {
  return !!protobuf && t instanceof protobuf.Enum;
}

export function isType(t: unknown): t is Type {
  return !!protobuf && t instanceof protobuf.Type;
}
