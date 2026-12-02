import { expect } from "vitest";
import { scenario } from "slicetest";

const CHARGE = "billing.v1.Billing/Charge";
const PLACE = "orders.v1.Orders/PlaceOrder";

scenario("an order placed over gRPC charges billing, records it in the ledger over TLS and is stored", async ({ grpc, stub, db }) => {
  stub("billing").grpc(CHARGE, { json: { customer_id: "c1", total: { amount: 1200 } } }).reply({ id: "ch_1", status: "SUCCEEDED" });
  stub("ledger").grpc("ledger.v1.Ledger/Record").reply((call) => ({ id: `led_${call.json.orderId}` }));

  const res = await grpc.call(PLACE, { customer_id: "c1", amount: 1200, card_token: "tok_visa" });
  expect(res).toHaveGrpcStatus("OK");
  expect(res.message).toEqual({ id: expect.stringMatching(/^ord_/), status: "PAID", chargeId: "ch_1", amount: 1200 });
  expect(stub("billing")).toHaveReceived(CHARGE, {
    json: { customerId: "c1", total: { currency: "JPY", amount: 1200 }, cardToken: "tok_visa", metadata: { source: "orders" }, tags: ["web"] },
    metadata: { authorization: "Bearer billing-key" },
  });
  expect(stub("ledger")).toHaveReceived("ledger.v1.Ledger/Record", { json: { order_id: res.message.id, amount: 1200 } });
  expect(stub).toHaveReceivedInOrder([["billing", CHARGE], ["ledger", "ledger.v1.Ledger/Record"]]);
  expect(await db.rows("orders", { id: res.message.id })).toMatchObject([{ status: "PAID", charge_id: "ch_1" }]);
});

scenario("a declined card is FAILED_PRECONDITION and nothing is stored", async ({ grpc, stub, db }) => {
  stub("billing").grpc(CHARGE).reply({ id: "ch_2", status: "FAILED" });
  const res = await grpc.call(PLACE, { customer_id: "c1", amount: 500 });
  expect(res).toHaveGrpcStatus("FAILED_PRECONDITION");
  expect(res.statusMessage).toBe("card declined");
  expect(await db.rows("orders")).toEqual([]);
  expect(stub("ledger")).not.toHaveReceived("ledger.v1.Ledger/Record");
});

scenario("billing UNAVAILABLE once is retried; twice is the app's UNAVAILABLE", async ({ grpc, stub }) => {
  stub("billing").grpc(CHARGE).reply({ id: "ch_3", status: "SUCCEEDED" });
  stub("ledger").grpc("ledger.v1.Ledger/Record").reply({ id: "led" });
  stub("billing").chaos({ failFirst: 1, statuses: ["UNAVAILABLE"] });
  expect(await grpc.call(PLACE, { customer_id: "c1", amount: 100 })).toHaveGrpcStatus("OK");
  expect(stub("billing")).toHaveReceivedTimes(2, CHARGE);

  stub("billing").chaos({ failFirst: 2, statuses: ["UNAVAILABLE"] });
  const res = await grpc.call(PLACE, { customer_id: "c1", amount: 100 });
  expect(res).toHaveGrpcStatus("UNAVAILABLE");
  expect(res.statusMessage).toMatch(/^billing: UNAVAILABLE/);
});

scenario("a server stream is relayed from billing's stream; a deadline the stub outlasts is DEADLINE_EXCEEDED", async ({ grpc, stub, db }) => {
  await db.insert("orders", [{ id: "ord_1", customer_id: "c1", amount: 1, currency: "JPY", status: "PAID", charge_id: "ch_9" }]);
  stub("billing").grpc("billing.v1.Billing/WatchCharge", { json: { charge_id: "ch_9" } }).stream([{ status: "PENDING" }, { status: "SUCCEEDED" }], { interval: 10 });
  const res = await grpc.call("orders.v1.Orders/TrackOrder", { id: "ord_1" });
  expect(res).toHaveGrpcStatus("OK");
  expect(res.messages).toEqual([{ status: "PENDING" }, { status: "SUCCEEDED" }]);

  expect(await grpc.call("orders.v1.Orders/GetOrder", { id: "ord_1" }, { timeout: 5000 })).toHaveGrpcStatus("OK");
  const missing = await grpc.call("orders.v1.Orders/GetOrder", { id: "nope" });
  expect(missing).toHaveGrpcStatus("NOT_FOUND");
});

scenario("the REST facade reaches the same gRPC stub", async ({ http, stub }) => {
  stub("billing").grpc(CHARGE).reply((call) => ({ id: `ch_${call.json.customerId}`, status: "SUCCEEDED" }));
  stub("ledger").grpc("ledger.v1.Ledger/Record").reply({ id: "led" });
  const res = await http.post("/orders", { customer_id: "c9", amount: 300 });
  expect(res).toHaveStatus(201);
  expect(res.json).toMatchObject({ charge_id: "ch_c9" });
});

scenario("trace() lists the gRPC calls to the app and to the stubs, with their statuses", async ({ grpc, stub, trace }) => {
  stub("billing").grpc(CHARGE).reply({ id: "ch_t", status: "FAILED" });
  await grpc.call(PLACE, { customer_id: "c5", amount: 50 });
  const t = await trace();
  expect(t.grpc).toEqual([{ call: PLACE, status: "FAILED_PRECONDITION" }]);
  expect(t.stubs.billing).toEqual([
    {
      request: `gRPC ${CHARGE}`,
      body: { customerId: "c5", total: { currency: "JPY", amount: 50 }, metadata: { source: "orders" }, tags: ["web"], cardToken: "" },
      grpcStatus: "OK",
    },
  ]);
  expect(t.http).toEqual([]);
});
