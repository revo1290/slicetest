import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { control, serveSession, waitForSession, type SessionState } from "../../src/session/session-cli.js";
import { formatReport, type RequestReport } from "../../src/reporting/session-report.js";
import { loadConfigFile } from "../../src/runner/vitest-plugin.js";
import { parseScenarioFile } from "../../src/scenario-yaml/parse.js";
import { fixtures } from "../support/paths.js";

const fixture = path.join(fixtures, "grpc-failing");
const config = path.join(fixture, "session.config.yaml");

test("a session calls the app's gRPC API, stubs gRPC methods, reports both and saves them as gRPC steps", { timeout: 180_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-grpc-session-"));
  const setup = { stateFile: path.join(dir, "ready.json"), token: randomBytes(16).toString("hex"), configFile: config };
  const served = serveSession(config, loadConfigFile(fixture, "session.config.yaml"), setup);
  const state = await waitForSession(setup.stateFile, served);
  const call = <T = unknown>(action: string, payload: Record<string, unknown> = {}) => control<T>({ ...state, token: setup.token } as SessionState, action, payload);
  const out = path.join(dir, "saved.scenario.yaml");
  try {
    const stubbed = await call<{ routes: string[] }>("stub", { name: "billing", method: "gRPC", path: "billing.v1.Billing/Charge", body: { id: "ch_1", status: "SUCCEEDED" }, times: 1 });
    expect(stubbed.routes).toEqual(["gRPC billing.v1.Billing/Charge (0/1 used)"]);

    const placed = await call<RequestReport>("request", { method: "gRPC", path: "orders.v1.Orders/PlaceOrder", json: { customer_id: "c1", amount: 1200 }, headers: { "x-trace": "t1" } });
    expect(placed.request).toEqual({ method: "gRPC", path: "orders.v1.Orders/PlaceOrder" });
    expect(placed.grpc).toMatchObject({ status: "OK", messages: [{ id: "ord_1", status: "PAID", chargeId: "ch_1" }] });
    expect(placed.stubCalls).toMatchObject([{ stub: "billing", method: "gRPC", path: "billing.v1.Billing/Charge", grpcStatus: "OK", matched: true }]);
    // The app's copy of orders.proto drifted from the contract: Order.amount is a string there.
    expect(placed.contract).toEqual(["app: gRPC orders.v1.Orders/PlaceOrder: amount: sent as length-delimited, but int64 is varint"]);
    const text = formatReport(placed);
    expect(text).toMatch(/^gRPC orders\.v1\.Orders\/PlaceOrder → OK \(\d+ms\)  \{"id":"ord_1"/);
    expect(text).toContain('stub calls:\n  billing: gRPC billing.v1.Billing/Charge → OK\n    {"customerId":"c1","total":{"currency":"JPY","amount":1200},"metadata":{},"tags":[]}');
    expect(text).toContain(".proto mismatches:\n  app: gRPC orders.v1.Orders/PlaceOrder: amount: sent as length-delimited, but int64 is varint");

    await call("stub", { name: "billing", method: "gRPC", path: "billing.v1.Billing/Charge", status: "UNAVAILABLE" });
    const failed = await call<RequestReport>("request", { method: "gRPC", path: "orders.v1.Orders/PlaceOrder", json: { customer_id: "c2", amount: 5 } });
    expect(failed.grpc).toMatchObject({ status: "UNAVAILABLE", statusMessage: expect.stringContaining("billing:") });
    expect(formatReport(failed)).toContain("  billing: gRPC billing.v1.Billing/Charge → UNAVAILABLE");

    // Mistakes come back as errors naming what to fix.
    await expect(call("stub", { name: "billing", method: "gRPC", path: "billing.v1.Billing/Chrage", body: {} })).rejects.toThrow(/Chrage is not a method in \.\.\/grpc\/protos\/billing\/v1\/billing\.proto \(closest: billing\.v1\.Billing\/Charge\)/);
    const wrong = await call<RequestReport>("request", { method: "gRPC", path: "orders.v1.Orders/PlaceOrder", json: { amout: 1 } });
    expect(wrong.error).toContain("amout: orders.v1.PlaceOrderRequest has no field amout");

    const saved = await call<{ file: string }>("save", { name: "grpc-session", out });
    const yaml = await readFile(saved.file, "utf8");
    const doc = parseScenarioFile(yaml, "saved.scenario.yaml");
    const steps = doc.scenarios[0]!.steps.map((s) => {
      const { line: _, ...rest } = s as typeof s & { line: number };
      return rest;
    });
    expect(steps.slice(0, 4)).toEqual([
      { stub: "billing", grpc: "billing.v1.Billing/Charge", reply: { message: { id: "ch_1", status: "SUCCEEDED" } }, times: 1 },
      { grpc: "orders.v1.Orders/PlaceOrder", message: { customer_id: "c1", amount: 1200 }, metadata: { "x-trace": "t1" }, expect: { message: { id: "ord_1", status: "PAID", chargeId: "ch_1", amount: 0 } } },
      { stub: "billing", grpc: "billing.v1.Billing/Charge", fail: "UNAVAILABLE" },
      { grpc: "orders.v1.Orders/PlaceOrder", message: { customer_id: "c2", amount: 5 }, expect: { status: "UNAVAILABLE" } },
    ]);
    expect(steps).toContainEqual({ received: "billing", grpc: "billing.v1.Billing/Charge", times: 2 });
  } finally {
    await call("stop").catch(() => {});
    await served;
    await rm(dir, { recursive: true, force: true });
  }
});
