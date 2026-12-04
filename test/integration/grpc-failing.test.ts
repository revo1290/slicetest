// The app side is @grpc/grpc-js, so the failure output is checked against a real gRPC implementation on every OS.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runFailingFixture } from "../support/run-fixture.js";

let output = "";
let diagrams = "";
let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-grpc-diagrams-"));
  output = await runFailingFixture("grpc-failing", { SLICETEST_DIAGRAMS: dir });
  diagrams = await readFile(path.join(dir, "failing.scenario.ts.md"), "utf8");
}, 120_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

const section = (title: string) => output.slice(output.indexOf(`stderr | ${title}`)).split("\n-----------------")[0]!;

test("an unmatched call names the closest route and the first differing field", () => {
  expect(output).toContain(
    [
      "stub calls with no matching route:",
      "  billing: billing.v1.Billing/Charge",
      "    closest route gRPC billing.v1.Billing/Charge: json.total.amount: expected 1200, got 1000",
      "    registered on billing: gRPC billing.v1.Billing/Charge + json conditions",
    ].join("\n"),
  );
});

test("the failure output lists the gRPC calls to the app and every stub call with its status and message", () => {
  const out = section("failing.scenario.ts > a call no route matches");
  expect(out).toMatch(/gRPC calls to the app:\n  orders\.v1\.Orders\/PlaceOrder → UNAVAILABLE "billing: slicetest: no stub for billing\.v1\.Billing\/Charge" \(\d+ms\)/);
  expect(out).toContain('stub calls during this scenario:\n  billing: billing.v1.Billing/Charge → UNIMPLEMENTED "slicetest: no stub for billing.v1.Billing/Charge" (no route matched)  {"customerId":"c1","total":{"currency":"JPY","amount":1000},"metadata":{},"tags":[]}');
  // grpc-js sends grpc-message "OK" with OK: not shown as if it were an error's message.
  expect(section("failing.scenario.ts > the app's reply doesn't match")).toMatch(/orders\.v1\.Orders\/PlaceOrder → OK \(\d+ms\)/);
});

test("a reply that drifted from the contract's .proto fails the scenario", () => {
  expect(output).toContain("slicetest: traffic doesn't match the .proto files:\n  app: gRPC orders.v1.Orders/PlaceOrder: amount: sent as length-delimited, but int64 is varint");
  expect(output).toContain(".proto mismatches:\n  app: gRPC orders.v1.Orders/PlaceOrder: amount: sent as length-delimited, but int64 is varint");
});

test("a method the provider's .proto doesn't have names the closest one", () => {
  expect(output).toContain("  billing: billing.v1.Billing/Authorize\n    billing.v1.Billing/Authorize is not a method in ../grpc/protos/billing/v1/billing.proto; closest: billing.v1.Billing/Charge");
});

test("requests and stub replies are checked against the .proto where they are written", () => {
  expect(output).toContain("slicetest: grpc.call(orders.v1.Orders/PlaceOrder) doesn't match orders.v1.PlaceOrderRequest:\n  customer: orders.v1.PlaceOrderRequest has no field customer (fields: customer_id, amount, currency, card_token)\n  amount: expected an integer (int64), got \"lots\"");
  expect(output).toContain('slicetest: stub("billing").grpc(billing.v1.Billing/Charge): the answer doesn\'t match billing.v1.Payment:\n  status: "DONE" isn\'t a value of billing.v1.ChargeStatus (CHARGE_STATUS_UNSPECIFIED, PENDING, SUCCEEDED, FAILED)');
});

test("an unexpected status shows its message; a YAML step names its file and line", () => {
  expect(output).toContain("expected orders.v1.Orders/GetOrder to answer OK, got NOT_FOUND: no such order");
  expect(output).toContain("failing.scenario.yaml:7 (a YAML grpc step names its file, line and status, step 2: gRPC orders.v1.Orders/GetOrder)");
});

test("the run ends with gRPC coverage, and fails below grpc.minCoverage", () => {
  expect(output).toContain(
    [
      "slicetest: gRPC coverage (../grpc/protos/orders/v1/orders.proto): 2/4 methods (50%)",
      "  orders.v1.Orders/PlaceOrder   ✓ OK, UNAVAILABLE",
      "  orders.v1.Orders/GetOrder     ✓ NOT_FOUND",
      "  orders.v1.Orders/TrackOrder   ✗",
      "  orders.v1.Orders/CancelOrder  ✗",
    ].join("\n"),
  );
  expect(output).toContain("slicetest: gRPC coverage 50% is below grpc.minCoverage (75%)");
  expect(output).toContain("slicetest: the app used 1 of 4 methods of billing (../grpc/protos/billing/v1/billing.proto)\n  billing.v1.Billing/Charge");
});

test("--diagrams draws gRPC calls with their statuses", () => {
  expect(diagrams).toContain(
    [
      "  test->>+app: gRPC orders.v1.Orders/PlaceOrder",
      "  app->>+s_billing: gRPC billing.v1.Billing/Charge",
      "  s_billing-->>-app: UNIMPLEMENTED no stub",
      "  app-->>-test: UNAVAILABLE billing: slicetest: no stub for billing.v1.Billing/Charge",
    ].join("\n"),
  );
  expect(diagrams).toContain("  test->>+app: gRPC orders.v1.Orders/GetOrder\n  app-->>-test: NOT_FOUND no such order");
});
