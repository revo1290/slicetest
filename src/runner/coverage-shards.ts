import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { OpenApiSpec } from "../protocols/openapi.js";
import type { Recorder } from "../stubs/recording.js";
import type { Stub } from "../stubs/stub.js";

/** Where a worker hands what it saw to the run, which merges the files when it ends. */
export interface ShardDirs {
  /** Documented responses of the app, for the coverage report. */
  coverage?: string;
  /** Operations of stubbed providers the app called, for the usage report. */
  usage?: string;
  /** `method status` of the app's gRPC methods, for the coverage report. */
  grpcCoverage?: string;
  /** Calls recorded from upstream services. */
  record?: string;
}

/** What one worker gathered for the run's coverage, usage and recording reports, until `flush()` hands it over. */
export class CoverageShards {
  /** Documented responses seen in this file. */
  readonly covered = new Set<string>();
  /** `method status` of the app's gRPC methods the scenarios called. */
  readonly grpcCovered = new Set<string>();
  /** Operations of stubbed providers (with an `openapi` spec or a `.proto`) the app called, per stub. */
  readonly #used = new Map<string, Set<string>>();

  constructor(readonly dirs: ShardDirs = {}) {}

  /** Note which provider operations the stubs were called for, before their calls are cleared. */
  collectUsage(stubs: ReadonlyMap<string, Stub>, specs: ReadonlyMap<string, OpenApiSpec>) {
    for (const [name, stub] of stubs) {
      if (!stub.proto) continue;
      const used = this.#used.get(name) ?? new Set<string>();
      for (const call of stub.calls()) if (call.grpc && stub.proto.method(call.grpc.method)) used.add(call.grpc.method);
      if (used.size) this.#used.set(name, used);
    }
    for (const [name, spec] of specs) {
      const used = this.#used.get(name) ?? new Set<string>();
      for (const call of stubs.get(name)!.calls()) {
        const op = spec.operationOf(call.method, call.path);
        if (op) used.add(op.key);
      }
      if (used.size) this.#used.set(name, used);
    }
  }

  /** Hand what was gathered so far to the run, and start over. */
  async flush(recorders: ReadonlyMap<string, Recorder>) {
    const { usage, grpcCoverage, coverage, record } = this.dirs;
    if (usage && this.#used.size > 0) {
      await writeShard(usage, Object.fromEntries([...this.#used].map(([k, v]) => [k, [...v]])));
      this.#used.clear();
    }
    if (grpcCoverage && this.grpcCovered.size > 0) {
      await writeShard(grpcCoverage, [...this.grpcCovered]);
      this.grpcCovered.clear();
    }
    if (coverage && this.covered.size > 0) {
      await writeShard(coverage, [...this.covered]);
      this.covered.clear();
    }
    for (const [name, recorder] of recorders) {
      const added = recorder.added().splice(0);
      if (record && added.length > 0) await writeShard(record, added, `${name}.`);
    }
  }
}

/** One file per worker and flush in `dir`, which the run merges when it ends. */
async function writeShard(dir: string, data: unknown, prefix = "") {
  await writeFile(path.join(dir, `${prefix}${process.pid}-${randomUUID()}.json`), JSON.stringify(data)).catch(() => {});
}
