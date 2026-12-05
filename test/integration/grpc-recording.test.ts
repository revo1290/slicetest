import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { GrpcClient } from "../../src/protocols/grpc-client.js";
import { ProtoSchema } from "../../src/protocols/grpc.js";
import { mergeRecordings, Recorder } from "../../src/stubs/recording.js";
import { Stub } from "../../src/stubs/stub.js";
import { fixtures } from "../support/paths.js";

const CHARGE = "billing.v1.Billing/Charge";
let proto: ProtoSchema;
let dir = "";
beforeAll(async () => {
  proto = await ProtoSchema.load(["protos/billing/v1/billing.proto"], ["protos"], path.join(fixtures, "grpc"), "stubs.billing.grpc.proto");
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-grpc-rec-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** A gRPC stub answered by `recorder`, as the runtime wires one with `upstream`. */
async function stubWith(recorder: Recorder) {
  const stub = await Stub.start("billing", { proto });
  stub.grpcFallback((call, method) => recorder.answerGrpc(call, method, proto), recorder.hint());
  return stub;
}

test("record mode forwards calls to the real service and keeps statuses, messages and streams; replay answers without it", async () => {
  // The "real" service: another gRPC server speaking the same .proto.
  const real = await Stub.start("real", { proto });
  real.grpc(CHARGE, { metadata: { authorization: "Bearer live" } }).reply({ id: "ch_live", status: "SUCCEEDED" }, { metadata: { "x-request-id": "r1", date: "today" } });
  real.grpc("billing.v1.Billing/Refund").fail("NOT_FOUND", "no such charge");
  real.grpc("billing.v1.Billing/WatchCharge").stream([{ status: "PENDING" }, { status: "SUCCEEDED" }]);
  const file = path.join(dir, "billing.yaml");
  const upstream = `http://127.0.0.1:${real.port}`;

  const recorder = await Recorder.load("billing", file, upstream, true);
  const stub = await stubWith(recorder);
  const client = new GrpcClient(stub.url, proto);
  const first = [
    await client.call(CHARGE, { customer_id: "c1", total: { amount: 1200 } }, { metadata: { authorization: "Bearer live" } }),
    await client.call("billing.v1.Billing/Refund", { charge_id: "ch_9" }),
    await client.call("billing.v1.Billing/WatchCharge", { charge_id: "ch_live" }),
  ];
  expect(first.map((r) => [r.status, r.statusMessage, r.messages])).toEqual([
    ["OK", "", [{ id: "ch_live", status: "SUCCEEDED" }]],
    ["NOT_FOUND", "no such charge", []],
    ["OK", "", [{ status: "PENDING" }, { status: "SUCCEEDED" }]],
  ]);
  expect(first[0]!.metadata).toMatchObject({ "x-request-id": "r1" });
  // Metadata is forwarded (the real service needs the key) but not written down.
  expect(real.calls(CHARGE)[0]!.grpc!.metadata).toMatchObject({ authorization: "Bearer live" });
  await mergeRecordings(file, upstream, recorder.added());
  const text = await readFile(file, "utf8");
  expect(text).not.toContain("Bearer live");
  expect(text).not.toContain("date");
  expect(text).toContain("status: NOT_FOUND");
  client.close();
  recorder.close();
  await stub.close();
  await real.close();

  // Replay: the real service is gone.
  const replayer = await Recorder.load("billing", file, upstream, false);
  const replay = await stubWith(replayer);
  const again = new GrpcClient(replay.url, proto);
  const second = [
    await again.call(CHARGE, { customer_id: "c1", total: { amount: 1200 } }),
    await again.call("billing.v1.Billing/Refund", { charge_id: "ch_9" }),
    await again.call("billing.v1.Billing/WatchCharge", { charge_id: "ch_live" }),
  ];
  expect(second.map((r) => [r.status, r.statusMessage, r.messages])).toEqual(first.map((r) => [r.status, r.statusMessage, r.messages]));
  expect(second[0]!.metadata).toMatchObject({ "x-request-id": "r1" });
  const missing = await again.call(CHARGE, { customer_id: "c2" });
  expect(missing.status).toBe("UNIMPLEMENTED");
  expect(missing.statusMessage).toBe(`slicetest: no stub for ${CHARGE} (${replayer.hint()})`);
  again.close();
  await replay.close();
});

test("an upstream that can't be reached fails the recording with its address", async () => {
  const recorder = await Recorder.load("billing", path.join(dir, "down.yaml"), "http://127.0.0.1:1", true);
  const stub = await stubWith(recorder);
  const client = new GrpcClient(stub.url, proto);
  const res = await client.call(CHARGE, {});
  expect(res.status).toBe("UNAVAILABLE");
  expect(String(stub.handlerErrors()[0]?.error)).toMatch(/recording stub billing: billing\.v1\.Billing\/Charge at http:\/\/127\.0\.0\.1:1 failed/);
  client.close();
  recorder.close();
  await stub.close();
});
