import path from "node:path";
import { beforeAll, expect, test } from "vitest";
import { ProtoSchema } from "../../src/protocols/grpc.js";
import { checkGrpcConditions } from "../../src/stubs/grpc-answer.js";
import { graphqlBuilder, grpcBuilder, httpRoute, newRoute } from "../../src/stubs/route-builders.js";
import type { Route } from "../../src/stubs/routes.js";
import type { RecordedCall, Stub } from "../../src/stubs/stub.js";
import { fixtures } from "../support/paths.js";

const stub = { name: "fake" } as Stub;
const open = (method = "GET", p = "/a") => {
  const added: Route[] = [];
  return { added, ...httpRoute(newRoute(method, p, {}), (route) => (added.push(route), stub)) };
};
const call = {} as RecordedCall;

let schema: ProtoSchema;
beforeAll(async () => {
  schema = await ProtoSchema.load(["protos/billing/v1/billing.proto"], ["protos"], path.join(fixtures, "grpc"), "stubs.billing.grpc.proto");
});

test("a new route has an upper-case method, the query of its path as a condition and the names its path captures", () => {
  expect(newRoute("get", "/search?q=tea", {})).toMatchObject({ method: "GET", path: "/search", match: { query: { q: "tea" } }, remaining: Infinity, hits: 0 });
  expect(newRoute("get", "/users/:id", {}).paramNames).toEqual(["id"]);
});

test("limits are set on the route and the stub comes back from the answer", () => {
  const { builder, added } = open();
  expect(builder.times(2).delay(30).optional().reply(201, { ok: true })).toBe(stub);
  expect(added[0]).toMatchObject({ remaining: 2, delayMs: 30, optional: true, respond: { status: 201, body: { ok: true } } });
  builder.once().networkError();
  expect(added[1]).toMatchObject({ remaining: 1, fault: "reset", respond: {} });
});

test("an answered route keeps the limits it had; changing the builder later doesn't reach it", () => {
  const { builder, added } = open();
  builder.times(1).reply(200);
  builder.times(5).reply(200);
  expect(added.map((r) => r.remaining)).toEqual([1, 5]);
});

test("replySequence answers in order and repeats the last; an empty list is rejected", async () => {
  const { builder, added } = open();
  builder.replySequence([{ status: 500 }, { status: 200 }]);
  const respond = added[0]!.respond as (c: RecordedCall) => { status: number };
  expect([respond(call).status, respond(call).status, respond(call).status]).toEqual([500, 200, 200]);
  expect(() => builder.replySequence([])).toThrow("slicetest: replySequence() needs at least one response");
});

test("a GraphQL builder keeps its own type through the limits and answers data or errors with status 200", async () => {
  const { builder, added } = open("*", "/graphql");
  const gql = graphqlBuilder(builder);
  expect(gql.times(3).delay(7).optional()).toBe(gql);
  gql.data((c: RecordedCall) => ({ seen: c === call }));
  expect(added[0]).toMatchObject({ remaining: 3, delayMs: 7, optional: true });
  expect(gql.once()).toBe(gql);
  gql.errors(["boom"], { partial: true });
  expect(added[1]!.remaining).toBe(1);
  const [data, errors] = [added[0]!.respond, added[1]!.respond];
  expect(await (data as (c: RecordedCall) => unknown)(call)).toEqual({ status: 200, body: { data: { seen: true } } });
  expect(errors).toEqual({ status: 200, body: { errors: [{ message: "boom" }], data: { partial: true } } });
});

test("a gRPC route carries its answer in `grpc`; replies are checked against the method when registered", () => {
  const charge = schema.require("billing.v1.Billing/Charge", "test");
  const where = 'stub("billing").grpc(billing.v1.Billing/Charge)';
  const { added, ...route } = open("POST", "/billing.v1.Billing/Charge");
  const g = grpcBuilder(route, charge, where);
  expect(g.times(4).delay(9).optional()).toBe(g);
  g.reply({ id: "ch_1" });
  expect(added[0]).toMatchObject({ remaining: 4, delayMs: 9, optional: true });
  expect(g.once()).toBe(g);
  g.fail("UNAVAILABLE", "down");
  expect(added[0]).toMatchObject({ grpc: { message: { id: "ch_1" } }, respond: {} });
  expect(added[1]!.grpc).toEqual({ fail: { status: "UNAVAILABLE", message: "down" } });
  expect(added[1]!.remaining).toBe(1);
  expect(() => g.reply({ nope: 1 })).toThrow(`slicetest: ${where}: the answer doesn't match billing.v1.Payment`);
  expect(() => g.stream([])).toThrow(`${where}: the method answers with one message; use .reply(message)`);
  expect(() => g.replySequence([])).toThrow("slicetest: replySequence() needs at least one answer");
});

test("a streaming method takes stream(), not reply()", () => {
  const watch = schema.require("billing.v1.Billing/WatchCharge", "test");
  const { added, ...route } = open("POST", "/billing.v1.Billing/WatchCharge");
  const g = grpcBuilder(route, watch, "w");
  expect(() => g.reply({ status: "PENDING" })).toThrow("slicetest: w: the method streams its replies; answer with .stream([...])");
  g.stream([{ status: "PENDING" }, { status: "SUCCEEDED" }]);
  expect(added[0]!.grpc).toEqual({ stream: [{ status: "PENDING" }, { status: "SUCCEEDED" }] });
});

test("gRPC route conditions are json and metadata, and a json the request type can't have is rejected", () => {
  const charge = schema.require("billing.v1.Billing/Charge", "test");
  expect(() => checkGrpcConditions("billing", charge, { json: { customer_id: "c1" }, metadata: { "x-key": "a" } })).not.toThrow();
  expect(() => checkGrpcConditions("billing", charge, { headers: {} } as never)).toThrow('stub("billing").grpc(billing.v1.Billing/Charge): unknown condition headers (gRPC routes take json and metadata)');
  expect(() => checkGrpcConditions("billing", charge, { json: { custmer_id: "c1" } })).toThrow(/the json condition can never match billing\.v1\.ChargeRequest:\n {2}.*custmer_id/);
});
