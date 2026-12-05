import { statusCode, type GrpcStatus } from "../protocols/grpc.js";
import { sleep } from "../util/sleep.js";

/**
 * Faults injected into a stub's answers, to test the app's retries, timeouts and
 * fallbacks. Random faults come from a seeded generator, so a failing run can be
 * replayed with the seed printed in the failure output.
 */
export interface ChaosOptions {
  /** Fail the first `n` calls, then answer normally: the shape of a retry test. */
  failFirst?: number;
  /** Share of calls (0–1) answered with one of `statuses`. */
  errorRate?: number;
  /** Error statuses to pick from. Default [500, 502, 503]; 429 and 503 come with `Retry-After: 1`. */
  statuses?: number[];
  /** Share of calls (0–1) whose connection is dropped without an answer. */
  networkErrorRate?: number;
  /** Extra delay for every call, in ms: a fixed value or a [min, max] range. */
  latency?: number | [number, number];
  /** Seed for the random choices. Default: `SLICETEST_CHAOS_SEED`, else random. */
  seed?: number;
}

/** `chaos()` on a gRPC stub: `statuses` are gRPC statuses. Default `["UNAVAILABLE", "INTERNAL", "UNKNOWN"]`. */
export interface GrpcChaosOptions extends Omit<ChaosOptions, "statuses"> {
  statuses?: GrpcStatus[];
}

/** What a faulting call gets: an error status (HTTP or gRPC code), or a dropped connection. */
export type Fault = { status: number } | "reset";

/** The faults of one stub for one scenario: its settings, its seeded random sequence and its call count. */
export class Chaos {
  #random: () => number;
  #calls = 0;

  private constructor(
    readonly opts: ChaosOptions,
    readonly seed: number,
    private readonly grpc: boolean,
  ) {
    this.#random = mulberry32(seed);
  }

  /** Checks `opts` for the stub `name` (a gRPC stub takes gRPC statuses) and fixes the seed. */
  static create(opts: ChaosOptions | GrpcChaosOptions, stub: { name: string; grpc: boolean }) {
    for (const key of ["errorRate", "networkErrorRate"] as const) {
      const v = opts[key];
      if (v !== undefined && !(v >= 0 && v <= 1)) throw new Error(`slicetest: chaos ${key} must be between 0 and 1, got ${v}`);
    }
    const statuses = opts.statuses as unknown[] | undefined;
    if (stub.grpc) {
      if (statuses && statuses.length === 0) throw new Error(`slicetest: chaos statuses of gRPC stub "${stub.name}" must list gRPC statuses, e.g. ["UNAVAILABLE"]`);
      for (const st of statuses ?? []) {
        if (statusCode(st, `chaos statuses of gRPC stub "${stub.name}"`) === 0) throw new Error(`slicetest: chaos statuses of gRPC stub "${stub.name}": OK isn't a fault`);
      }
    } else if (statuses && (statuses.length === 0 || statuses.some((s) => !Number.isInteger(s) || (s as number) < 400 || (s as number) > 599))) {
      throw new Error(`slicetest: chaos statuses must be 4xx/5xx codes, got ${JSON.stringify(statuses)}`);
    }
    const envSeed = Number(process.env.SLICETEST_CHAOS_SEED);
    const seed = opts.seed ?? (Number.isInteger(envSeed) ? envSeed : Math.floor(Math.random() * 2 ** 31));
    return new Chaos(opts as ChaosOptions, seed, stub.grpc);
  }

  /** Delay and fault for the next call, consuming the random sequence in a fixed order. */
  async next(): Promise<Fault | undefined> {
    const { opts } = this;
    const random = this.#random;
    const n = ++this.#calls;
    const lat = opts.latency;
    const ms = lat === undefined ? 0 : Array.isArray(lat) ? lat[0] + Math.floor(random() * (lat[1] - lat[0] + 1)) : lat;
    if (ms > 0) await sleep(ms);
    const statuses = this.grpc
      ? ((opts.statuses as unknown[] | undefined) ?? ["UNAVAILABLE", "INTERNAL", "UNKNOWN"]).map((st) => statusCode(st))
      : (opts.statuses ?? [500, 502, 503]);
    const pick = () => statuses[Math.floor(random() * statuses.length)]!;
    if (opts.failFirst !== undefined && n <= opts.failFirst) return { status: pick() };
    const roll = random();
    if (roll < (opts.networkErrorRate ?? 0)) return "reset";
    if (roll < (opts.networkErrorRate ?? 0) + (opts.errorRate ?? 0)) return { status: pick() };
    return undefined;
  }

  /** The settings and what they did, for failure output. `faulted` is how many of the calls got a fault. */
  describe(stubName: string, faulted: number) {
    const settings = Object.entries(this.opts)
      .filter(([k]) => k !== "seed")
      .map(([k, v]) => `${k} ${JSON.stringify(v)}`)
      .join(", ");
    return `chaos on ${stubName}: ${settings}; ${faulted} of ${this.#calls} calls faulted. Replay with SLICETEST_CHAOS_SEED=${this.seed}`;
  }
}

/** A small seeded PRNG: the same seed gives the same faults on every run. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
