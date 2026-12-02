import { expect } from "vitest";
import { scenario } from "slicetest";

const CHARGE = "billing.v1.Billing/Charge";
const PLACE = "orders.v1.Orders/PlaceOrder";

scenario("a call no route matches: the closest route and the first differing field", async ({ grpc, stub }) => {
  stub("billing").grpc(CHARGE, { json: { total: { amount: 1200 } } }).reply({ id: "ch_1", status: "SUCCEEDED" });
  expect(await grpc.call(PLACE, { customer_id: "c1", amount: 1000 })).toHaveGrpcStatus("OK");
});

scenario("the app's reply doesn't match the contract's .proto", async ({ grpc, stub }) => {
  stub("billing").grpc(CHARGE).reply({ id: "ch_2", status: "SUCCEEDED" });
  expect(await grpc.call(PLACE, { customer_id: "c2", amount: 1200 })).toHaveGrpcStatus("OK");
});

scenario("the app calls a method the provider's .proto doesn't have", async ({ grpc }) => {
  await grpc.call(PLACE, { customer_id: "pre-auth", amount: 1 });
});

scenario("a request the test sends is checked before it leaves", async ({ grpc }) => {
  await grpc.call(PLACE, { customer: "c1", amount: "lots" });
});

scenario("a stub reply that breaks the .proto fails where it is written", async ({ stub }) => {
  stub("billing").grpc(CHARGE).reply({ id: "ch_1", status: "DONE" });
});

scenario("an error status the scenario doesn't expect shows the status message", async ({ grpc }) => {
  expect(await grpc.call("orders.v1.Orders/GetOrder", { id: "x" })).toHaveGrpcStatus("OK");
});
