import { expect, test } from "vitest";
import { Chaos } from "../../src/stubs/chaos.js";

const http = { name: "payments", grpc: false };
const grpc = { name: "billing", grpc: true };

test("a rate outside 0-1 and statuses that aren't faults are rejected, naming the option", () => {
  expect(() => Chaos.create({ errorRate: 1.5 }, http)).toThrow("slicetest: chaos errorRate must be between 0 and 1, got 1.5");
  expect(() => Chaos.create({ networkErrorRate: -0.1 }, http)).toThrow("chaos networkErrorRate must be between 0 and 1");
  expect(() => Chaos.create({ statuses: [200] }, http)).toThrow("chaos statuses must be 4xx/5xx codes, got [200]");
  expect(() => Chaos.create({ statuses: [] }, http)).toThrow("chaos statuses must be 4xx/5xx codes, got []");
  expect(() => Chaos.create({ statuses: [] }, grpc)).toThrow('chaos statuses of gRPC stub "billing" must list gRPC statuses');
  expect(() => Chaos.create({ statuses: ["OK"] }, grpc)).toThrow('chaos statuses of gRPC stub "billing": OK isn\'t a fault');
});

test("failFirst faults exactly the first n calls, then none", async () => {
  const chaos = Chaos.create({ failFirst: 2, statuses: [503], seed: 1 }, http);
  expect(await chaos.next()).toEqual({ status: 503 });
  expect(await chaos.next()).toEqual({ status: 503 });
  expect(await chaos.next()).toBeUndefined();
});

test("the same seed gives the same faults; a gRPC stub picks gRPC status codes", async () => {
  const run = async (seed: number) => {
    const chaos = Chaos.create({ errorRate: 0.5, networkErrorRate: 0.2, seed }, http);
    return Promise.all(Array.from({ length: 30 }, () => chaos.next()));
  };
  expect(await run(7)).toEqual(await run(7));
  expect(await run(7)).not.toEqual(await run(8));
  const g = Chaos.create({ failFirst: 5, seed: 3 }, grpc);
  for (let i = 0; i < 5; i++) expect([14, 13, 2]).toContain(((await g.next()) as { status: number }).status);
});

test("describe names the stub, the settings without the seed, the faulted count and how to replay", async () => {
  const chaos = Chaos.create({ failFirst: 1, statuses: [500], seed: 42 }, http);
  await chaos.next();
  await chaos.next();
  expect(chaos.describe("payments", 1)).toBe('chaos on payments: failFirst 1, statuses [500]; 1 of 2 calls faulted. Replay with SLICETEST_CHAOS_SEED=42');
});
