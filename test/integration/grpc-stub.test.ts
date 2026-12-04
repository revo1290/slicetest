import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { GrpcClient } from "../../src/protocols/grpc-client.js";
import { ProtoSchema } from "../../src/protocols/grpc.js";
import { Stub } from "../../src/stubs/stub.js";
import "../../src/assertions/matchers.js";
import { fixtures } from "../support/paths.js";

const root = path.join(fixtures, "grpc");
let stub: Stub;
let client: GrpcClient;
beforeAll(async () => {
  const proto = await ProtoSchema.load(["protos/billing/v1/billing.proto"], ["protos"], root, "stubs.billing.grpc.proto");
  stub = await Stub.start("billing", { proto });
  client = new GrpcClient(stub.url, proto);
});
afterEach(() => stub.reset());
afterAll(async () => {
  client.close();
  await stub.close();
});

const CHARGE = "billing.v1.Billing/Charge";

test("its url is host:port, as gRPC clients take it", () => {
  expect(stub.url).toBe(`127.0.0.1:${stub.port}`);
});

test("answers a matching call and records it with its message and metadata", async () => {
  stub.grpc(CHARGE, { json: { total: { amount: 1200 } } }).reply({ id: "ch_1", status: "SUCCEEDED" }, { metadata: { "x-request-id": "r1" } });
  const res = await client.call(CHARGE, { customer_id: "c1", total: { currency: "JPY", amount: 1200 } }, { metadata: { authorization: "Bearer t" } });
  expect(res).toMatchObject({ status: "OK", code: 0, message: { id: "ch_1", status: "SUCCEEDED" }, metadata: { "x-request-id": "r1" }, problems: [] });
  const [call] = stub.calls(CHARGE);
  expect(call!.json).toEqual({ customerId: "c1", total: { currency: "JPY", amount: 1200 }, metadata: {}, tags: [] });
  expect(call!.grpc).toMatchObject({ method: CHARGE, status: "OK", metadata: { authorization: "Bearer t" }, replies: [{ id: "ch_1", status: "SUCCEEDED" }], problems: [], replyProblems: [] });
  expect(stub).toHaveReceived(CHARGE, { json: { total: { amount: 1200 } }, metadata: { authorization: /^Bearer / } });
  expect(stub).not.toHaveReceived(CHARGE, { json: { total: { amount: 1 } } });
  expect(stub).toHaveReceivedTimes(1, CHARGE);
});

test("conditions may use proto field names, 64-bit integers as strings and enum numbers, as replies may", async () => {
  stub.grpc(CHARGE, { json: { customer_id: "c1", total: { amount: "1200" }, metadata: { source: "web" } } }).reply({ id: "ch_1" });
  const res = await client.call(CHARGE, { customerId: "c1", total: { amount: 1200 }, metadata: { source: "web" } });
  expect(res.status).toBe("OK");
  expect(stub).toHaveReceived(CHARGE, { json: { customer_id: "c1", total: { amount: "1200" } } });
  stub.grpc("billing.v1.Billing/WatchCharge").stream([{ status: 2 }]);
  expect((await client.call("billing.v1.Billing/WatchCharge", { charge_id: "ch_1" })).messages).toEqual([{ status: "SUCCEEDED" }]);
  expect(stub).toHaveReceived("billing.v1.Billing/WatchCharge", { json: { charge_id: expect.stringMatching(/^ch_/) } });
});

test("a function reply sees the call; fail() answers a status with its message", async () => {
  stub.grpc(CHARGE).reply((call) => ({ id: `ch_${call.json.customerId}` }));
  stub.grpc("billing.v1.Billing/Refund").fail("NOT_FOUND", "no such charge — ch_9");
  expect((await client.call(CHARGE, { customer_id: "c7" })).message).toEqual({ id: "ch_c7", status: "CHARGE_STATUS_UNSPECIFIED" });
  const refund = await client.call("billing.v1.Billing/Refund", { charge_id: "ch_9" });
  expect(refund).toMatchObject({ status: "NOT_FOUND", code: 5, statusMessage: "no such charge — ch_9", messages: [] });
});

test("a call no route matches gets UNIMPLEMENTED, and the explanation names the first differing field", async () => {
  stub.grpc(CHARGE, { json: { total: { amount: 1200 } } }).reply({ id: "ch_1" });
  const res = await client.call(CHARGE, { total: { amount: 1000 } });
  expect(res).toMatchObject({ status: "UNIMPLEMENTED", statusMessage: `slicetest: no stub for ${CHARGE}` });
  const [call] = stub.unmatched();
  expect(stub.explain(call!)).toBe(`closest route gRPC ${CHARGE}: json.total.amount: expected 1200, got 1000`);
  expect(stub.describeRoutes()).toEqual([`gRPC ${CHARGE} + json conditions`]);
});

test("the closest route by method name, and metadata differences", async () => {
  stub.grpc("billing.v1.Billing/Refund").reply({ id: "r" });
  stub.grpc(CHARGE, { metadata: { authorization: "Bearer good" } }).reply({ id: "c" });
  await client.call(CHARGE, {}, { metadata: { authorization: "Bearer bad" } });
  expect(stub.explain(stub.unmatched()[0]!)).toBe(`closest route gRPC ${CHARGE}: metadata authorization: expected "Bearer good", got "Bearer bad"`);
  await client.call("billing.v1.Billing/LegacyCharge", {});
  expect(stub.explain(stub.unmatched()[1]!)).toBe(`closest route gRPC ${CHARGE}: method is billing.v1.Billing/LegacyCharge, the route is ${CHARGE}; metadata authorization: expected "Bearer good", got nothing`);
});

test("a method the .proto doesn't have is UNIMPLEMENTED and a contract problem naming the closest method", async () => {
  const other = await ProtoSchema.load(["protos/orders/v1/orders.proto"], [], root, "x");
  const wrong = new GrpcClient(stub.url, other);
  const res = await wrong.call("orders.v1.Orders/GetOrder", { id: "1" });
  wrong.close();
  expect(res.status).toBe("UNIMPLEMENTED");
  const [call] = stub.unmatched();
  expect(call!.grpc!.problems).toEqual(["orders.v1.Orders/GetOrder is not a method in protos/billing/v1/billing.proto (closest: billing.v1.Billing/Charge)"]);
  expect(stub.explain(call!)).toBe("orders.v1.Orders/GetOrder is not a method in protos/billing/v1/billing.proto; closest: billing.v1.Billing/Charge");
});

test("a server stream sends its messages in order, then the status", async () => {
  stub.grpc("billing.v1.Billing/WatchCharge").stream([{ status: "PENDING" }, { status: "SUCCEEDED" }], { interval: 20 });
  const res = await client.call("billing.v1.Billing/WatchCharge", { charge_id: "ch_1" });
  expect(res).toMatchObject({ status: "OK", messages: [{ status: "PENDING" }, { status: "SUCCEEDED" }] });
  expect(res.durationMs).toBeGreaterThanOrEqual(18);
  stub.grpc("billing.v1.Billing/WatchCharge").stream([{ status: "PENDING" }], { fail: { status: "UNAVAILABLE", message: "lost" } });
  expect(await client.call("billing.v1.Billing/WatchCharge", {})).toMatchObject({ status: "UNAVAILABLE", statusMessage: "lost", messages: [{ status: "PENDING" }] });
});

test("networkError and chaos fail the way a dropped connection and a flaky server do", async () => {
  stub.grpc(CHARGE).once().networkError();
  stub.grpc(CHARGE).reply({ id: "ok" });
  expect((await client.call(CHARGE, {})).status).toBe("OK");
  stub.reset();
  stub.grpc(CHARGE).networkError();
  expect((await client.call(CHARGE, {})).status).toBe("UNAVAILABLE");
  stub.reset();
  stub.grpc(CHARGE).reply({ id: "ok" });
  stub.chaos({ failFirst: 2, statuses: ["RESOURCE_EXHAUSTED"], seed: 1 });
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await client.call(CHARGE, {})).status);
  expect(statuses).toEqual(["RESOURCE_EXHAUSTED", "RESOURCE_EXHAUSTED", "OK"]);
  expect(stub.faults().map((c) => c.fault)).toEqual(["RESOURCE_EXHAUSTED", "RESOURCE_EXHAUSTED"]);
  expect(() => stub.chaos({ statuses: [503] as never })).toThrow(/must be a gRPC status/);
  expect(() => stub.chaos({ statuses: ["OK"] })).toThrow(/OK isn't a fault/);
});

test("a reply that doesn't match the .proto is INTERNAL for the app and a problem for the scenario", async () => {
  stub.grpc(CHARGE).reply(() => ({ id: 7, colour: "red" }));
  const res = await client.call(CHARGE, {});
  expect(res.status).toBe("INTERNAL");
  expect(stub.calls()[0]!.grpc!.replyProblems).toEqual(["id: expected a string, got 7", "colour: billing.v1.Payment has no field colour (fields: id, status, total, created_at)"]);
});

test("routes are checked against the .proto when they are registered", () => {
  expect(() => stub.grpc("billing.v1.Billing/Chrage")).toThrow('stub("billing").grpc(): billing.v1.Billing/Chrage is not a method in protos/billing/v1/billing.proto (closest: billing.v1.Billing/Charge)');
  expect(() => stub.grpc(CHARGE, { json: { amout: 1 } })).toThrow(/the json condition can never match billing\.v1\.ChargeRequest:\n  amout: billing\.v1\.ChargeRequest has no field amout/);
  expect(() => stub.grpc(CHARGE, { json: { customer_id: expect.any(String), total: { amount: expect.any(Number) } } })).not.toThrow();
  expect(() => stub.grpc(CHARGE).reply({ status: "DONE" })).toThrow(/the answer doesn't match billing\.v1\.Payment:\n  status: "DONE" isn't a value of billing\.v1\.ChargeStatus/);
  expect(() => stub.grpc("billing.v1.Billing/WatchCharge").reply({})).toThrow(/streams its replies; answer with \.stream/);
  expect(() => stub.grpc(CHARGE).stream([{}])).toThrow(/answers with one message; use \.reply/);
  expect(() => stub.grpc(CHARGE).fail("DOWN" as never)).toThrow(/must be a gRPC status/);
  expect(() => stub.on("POST", "/x")).toThrow('stub "billing" is a gRPC stub (protos/billing/v1/billing.proto): use stub("billing").grpc("billing.v1.Billing/Charge") instead of on()');
});

test("unused gRPC routes are reported by method; optional ones aren't", () => {
  stub.grpc(CHARGE).reply({});
  stub.grpc("billing.v1.Billing/Refund").optional().reply({});
  expect(stub.unusedRoutes()).toEqual([`gRPC ${CHARGE}`]);
});

test("replySequence answers in turn, the last one repeating", async () => {
  stub.grpc(CHARGE).replySequence([{ fail: "UNAVAILABLE" }, { message: { id: "ch_2" } }]);
  const out = [];
  for (let i = 0; i < 3; i++) out.push((await client.call(CHARGE, {})).status);
  expect(out).toEqual(["UNAVAILABLE", "OK", "OK"]);
});

test("an HTTP stub refuses grpc()", async () => {
  const http = await Stub.start("plain");
  expect(() => http.grpc(CHARGE)).toThrow('stub "plain" has no .proto: declare it as { name: "plain", grpc: { proto: "path/to/service.proto" } } to answer gRPC');
  await http.close();
});

test("reset, as at the start of a scenario, drops gRPC routes, calls and chaos, and the client's calls", async () => {
  stub.grpc(CHARGE).reply({ id: "ch_1" });
  stub.chaos({ failFirst: 5, statuses: ["UNAVAILABLE"], seed: 1 });
  await client.call(CHARGE, {});
  stub.reset();
  client.reset();
  expect(stub.calls(CHARGE)).toEqual([]);
  expect(client.calls).toEqual([]);
  const res = await client.call(CHARGE, {});
  expect(res).toHaveGrpcStatus("UNIMPLEMENTED");
  expect(stub.faults()).toEqual([]);
});
