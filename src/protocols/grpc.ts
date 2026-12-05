/**
 * gRPC on top of `.proto` files: the status codes and the services of the loaded files. Messages as JSON are in
 * grpc-encode.ts and grpc-decode.ts, the wire format in grpc-wire-check.ts and grpc-framing.ts. The stub server
 * (stubs/stub.ts) and the client to the app (grpc-client.ts) use them.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { editDistance } from "../util/edit-distance.js";
import { allServices, loadProtobuf, type Root } from "./grpc-protobuf.js";
import type { MessageType } from "./grpc-types.js";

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
      const d = editDistance(k.toLowerCase(), key.replace(/^\//, "").toLowerCase());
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
