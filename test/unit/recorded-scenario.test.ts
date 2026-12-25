import path from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { buildScenario, type Exchange } from "../../src/scenario-yaml/recorded-scenario.js";
import type { RecordedCall } from "../../src/stubs/stub.js";
import { parseScenarioFile } from "../../src/scenario-yaml/parse.js";
import { fixtures } from "../support/paths.js";

const x = (method: string, path: string, status: number, response: unknown, body?: unknown): Exchange => ({
  method,
  path,
  contentType: body === undefined ? undefined : "application/json",
  body: body === undefined ? "" : JSON.stringify(body),
  status,
  responseType: typeof response === "string" ? "text/plain" : "application/json",
  response: typeof response === "string" ? response : JSON.stringify(response),
});

const call = (method: string, path: string, status: number, body: string): RecordedCall =>
  ({ method, path, query: new URLSearchParams(), headers: {}, body: "", json: undefined, params: {}, matched: false, fallback: true, response: { status, headers: { "content-type": "application/json" }, body } }) as RecordedCall;

test("a session becomes stubs, requests with loosened expectations, captures, received calls and change counts", () => {
  const id = "0b7e6c1e-5f2a-4c7e-9a51-3f1d2e4c5b6a";
  const { yaml, summary } = buildScenario(
    [
      x("POST", "/orders", 201, { id, createdAt: "2026-10-01T08:00:00Z", total: 1200 }, { sku: "A-1" }),
      x("GET", "/assets/app.js", 200, "console.log(1)"),
      x("POST", `/orders/${id}/pay`, 200, "paid", { token: "tok_visa" }),
      x("GET", `/orders/${id}`, 200, { id, status: "paid" }),
    ],
    { stripe: [call("POST", "/v1/charges", 200, '{"id":"ch_1"}'), call("POST", "/v1/charges", 402, '{"error":"declined"}')], mail: [] },
    { orders: { inserted: [{ id }], updated: [{ key: { id }, before: {}, after: {}, changed: [] }], deleted: [] } },
    { name: "checkout", now: new Date("2026-10-01T00:00:00Z") },
  );
  expect(summary).toEqual({ requests: 3, skippedAssets: 1, stubs: 1, tables: ["orders"], unanswered: [], secrets: ["step 3: json.token → SLICETEST_REPLAY_SECRET_1"] });
  expect(yaml).toMatch(/^# Recorded with `npx slicetest record` on 2026-10-01/);
  expect(parse(yaml).scenarios[0]).toEqual({
    name: "checkout",
    steps: [
      { stub: "stripe", on: "POST /v1/charges", sequence: [{ status: 200, body: { id: "ch_1" } }, { status: 402, body: { error: "declined" } }] },
      {
        request: "POST /orders",
        json: { sku: "A-1" },
        expect: { status: 201, json: { id: { $type: "string" }, createdAt: { $type: "string" }, total: 1200 } },
        capture: { id: "json.id" },
      },
      { request: "POST /orders/{{id}}/pay", json: { token: "{{env.SLICETEST_REPLAY_SECRET_1}}" }, expect: { status: 200, text: "paid" } },
      { request: "GET /orders/{{id}}", expect: { status: 200, json: { id: { $type: "string" }, status: "paid" } } },
      { received: "stripe", call: "POST /v1/charges", times: 2 },
      { changes: { orders: { inserted: 1, updated: 1 } } },
    ],
  });
  // What record writes is a valid scenario file.
  expect(() => parseScenarioFile(yaml, "recorded.scenario.yaml")).not.toThrow();
});

test("calls no stub answered are listed for the user instead of recorded", () => {
  const { yaml, summary } = buildScenario([x("POST", "/signup", 502, { error: "upstream" }, { email: "a@b.c" })], { crm: [call("POST", "/contacts", 501, "")] }, {});
  expect(summary.unanswered).toEqual(["crm: POST /contacts"]);
  expect(yaml).toContain("# - These calls got no answer while recording (register a route, or give the stub an upstream / autoReply): crm: POST /contacts");
  expect(parse(yaml).scenarios[0].steps.some((s: Record<string, unknown>) => "stub" in s)).toBe(false);
});

test("a form request keeps repeated and bracketed fields, and replays as the same body", async () => {
  const { encodeForm } = await import("../../src/protocols/form.js");
  const body = "to=a&to=b&metadata%5Border%5D=7&items%5B0%5D%5Bsku%5D=s1&note=hi";
  const exchange: Exchange = { method: "POST", path: "/send", contentType: "application/x-www-form-urlencoded", body, status: 204, responseType: undefined, response: "" };
  const step = parse(buildScenario([exchange], {}, {}).yaml).scenarios[0].steps[0];

  expect(step.form).toEqual({ to: ["a", "b"], metadata: { order: "7" }, items: [{ sku: "s1" }], note: "hi" });
  expect(String(encodeForm(step.form))).toBe(body);
});

test("a session's arranged steps keep their place, made rows become captures, and calls a session route answered aren't stubbed twice", () => {
  const uid = "u_8f3a91";
  const routed = { ...call("POST", "/hook", 200, '{"ok":true}'), matched: true, fallback: false } as RecordedCall;
  const { yaml } = buildScenario(
    [
      { step: { stub: "slack", on: "POST /hook", reply: { status: 200, body: { ok: true } } } },
      { step: { make: "users", rows: { name: "Ann" } }, values: { "row.id": uid, "row.name": "Ann" } },
      { ...x("POST", `/users/${uid}/polls`, 201, { id: 7 }, { title: "Tea?" }), headers: { "x-tenant": "t1" }, auth: { sub: "admin" } },
    ],
    { slack: [routed] },
    { polls: { inserted: [{ id: 7 }], updated: [], deleted: [] } },
    { name: "polls", tool: "session" },
  );
  expect(yaml).toMatch(/^# Saved with `npx slicetest session save` on /);
  expect(parse(yaml).scenarios[0].steps).toEqual([
    { stub: "slack", on: "POST /hook", reply: { status: 200, body: { ok: true } } },
    { make: "users", rows: { name: "Ann" }, capture: { id: "row.id" } },
    {
      request: "POST /users/{{id}}/polls",
      headers: { "x-tenant": "t1" },
      auth: { sub: "admin" },
      json: { title: "Tea?" },
      expect: { status: 201, json: { id: 7 } },
    },
    { received: "slack", call: "POST /hook", times: 1 },
    { changes: { polls: { inserted: 1 } } },
  ]);
  expect(() => parseScenarioFile(yaml, "polls.scenario.yaml")).not.toThrow();
});

const grpcCall = (method: string, status: string, replies: unknown[], opts: { matched?: boolean; fallback?: boolean; message?: string; stream?: boolean } = {}): RecordedCall =>
  ({
    method: "POST",
    path: `/${method}`,
    query: new URLSearchParams(),
    headers: {},
    body: "",
    json: { customerId: "c1" },
    params: {},
    matched: opts.matched ?? true,
    fallback: opts.fallback ?? true,
    response: { status: 200, headers: {}, body: JSON.stringify(replies[0] ?? "") },
    grpc: { method, messages: [{ customerId: "c1" }], metadata: {}, status, ...(opts.message ? { statusMessage: opts.message } : {}), ...(opts.stream ? { serverStreaming: true } : {}), replies, problems: [], replyProblems: [] },
  }) as RecordedCall;

test("calls to a gRPC stub become gRPC stub and received steps; unanswered ones are listed", () => {
  const calls = {
    billing: [
      grpcCall("billing.v1.Billing/Charge", "OK", [{ id: "ch_1", status: "SUCCEEDED" }]),
      grpcCall("billing.v1.Billing/Refund", "NOT_FOUND", [], { message: "no such charge" }),
      grpcCall("billing.v1.Billing/WatchCharge", "OK", [{ status: "PENDING" }, { status: "SUCCEEDED" }], { stream: true }),
      grpcCall("billing.v1.Billing/Charge", "UNIMPLEMENTED", [], { matched: false, fallback: false, message: "slicetest: no stub for billing.v1.Billing/Charge" }),
    ],
  };
  const { yaml, summary } = buildScenario([x("POST", "/orders", 201, { id: 1 })], calls, {}, { tool: "session" });
  const steps = parse(yaml).scenarios[0].steps;
  expect(steps.filter((s: Record<string, unknown>) => "stub" in s)).toEqual([
    { stub: "billing", grpc: "billing.v1.Billing/Charge", reply: { message: { id: "ch_1", status: "SUCCEEDED" } } },
    { stub: "billing", grpc: "billing.v1.Billing/Refund", fail: { status: "NOT_FOUND", message: "no such charge" } },
    { stub: "billing", grpc: "billing.v1.Billing/WatchCharge", reply: { stream: [{ status: "PENDING" }, { status: "SUCCEEDED" }] } },
  ]);
  expect(steps.filter((s: Record<string, unknown>) => "received" in s)).toEqual([
    { received: "billing", grpc: "billing.v1.Billing/Charge", times: 1 },
    { received: "billing", grpc: "billing.v1.Billing/Refund", times: 1 },
    { received: "billing", grpc: "billing.v1.Billing/WatchCharge", times: 1 },
  ]);
  expect(summary.unanswered).toEqual(["billing: gRPC billing.v1.Billing/Charge"]);
  expect(() => parseScenarioFile(yaml, "saved.scenario.yaml")).not.toThrow();
});

test("the scenario's $schema line points at the schema relative to where it is written", () => {
  const file = path.join(fixtures, "record", "recorded", "x.scenario.yaml");
  const { yaml } = buildScenario([], {}, {}, { file });
  expect(yaml).toContain("\n# yaml-language-server: $schema=../../../../schema/scenario.schema.json\n");
});

test("saved scenarios externalize credentials from routes, forms, headers and typed data", () => {
  const entries: Parameters<typeof buildScenario>[0] = [
    { ...x("POST", "/login?api_key=query-secret", 200, { token: 74891 }, { password: { secret: "nested-secret" } }), headers: { authorization: "Bearer example-secret" } },
    { method: "POST", path: "/form", status: 204, response: "", contentType: "application/x-www-form-urlencoded", body: "password=form-secret&note=visible" },
    { step: { grpc: "demo.Service/Call", message: { token: 39248 } } },
  ];
  const { yaml, summary } = buildScenario(entries, {}, {}, { tool: "session" });
  expect(yaml).not.toMatch(/query-secret|example-secret|nested-secret|form-secret|39248|74891/);
  expect(parse(yaml).scenarios[0].steps).toMatchObject([
    { request: "POST {{env.SLICETEST_REPLAY_SECRET_1}}", headers: { authorization: "{{env.SLICETEST_REPLAY_SECRET_2}}" }, json: { password: "{{envJson.SLICETEST_REPLAY_SECRET_3}}" } },
    { form: { password: "{{env.SLICETEST_REPLAY_SECRET_4}}", note: "visible" } },
    { grpc: "demo.Service/Call", message: { token: "{{envJson.SLICETEST_REPLAY_SECRET_5}}" } },
    { changes: {} },
  ]);
  expect(summary.secrets).toHaveLength(5);
  expect(() => parseScenarioFile(yaml, "saved.scenario.yaml")).not.toThrow();
});

test("a body sent as text keeps its content type, without which the replay sends it as text/plain", () => {
  const xml: Exchange = { method: "POST", path: "/soap", contentType: "text/xml; charset=utf-8", body: "<ping/>", status: 200, response: "" };
  const form = '--b1\r\nContent-Disposition: form-data; name="title"\r\n\r\nTea\r\n--b1--\r\n';
  const multipart: Exchange = { method: "POST", path: "/upload", contentType: "multipart/form-data; boundary=b1", body: form, status: 201, response: "" };
  const own: Exchange = { ...xml, headers: { "Content-Type": "application/soap+xml" } };
  const { yaml } = buildScenario([xml, multipart, own], {}, {});
  const [first, second, third] = parse(yaml).scenarios[0].steps;
  expect([first.headers, first.body]).toEqual([{ "content-type": "text/xml; charset=utf-8" }, "<ping/>"]);
  expect([second.headers, second.body]).toEqual([{ "content-type": "multipart/form-data; boundary=b1" }, form]);
  // A header the session was given stands.
  expect(third.headers).toEqual({ "Content-Type": "application/soap+xml" });
  expect(yaml).not.toContain("wasn't text");
});

test("a secret field of a multipart request is replaced by an environment reference, and a file that wasn't text is pointed out", () => {
  const form = '--b1\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--b1--\r\n';
  const login: Exchange = { method: "POST", path: "/login", contentType: "multipart/form-data; boundary=b1", body: form, status: 200, response: "" };
  const upload: Exchange = { method: "POST", path: "/avatar", contentType: "image/png", body: "\uFFFDPNG", lossy: true, status: 201, response: "" };
  const { yaml, summary } = buildScenario([login, upload], {}, {});
  expect(yaml).not.toContain("hunter2");
  expect(summary.secrets).toEqual(["step 1: body → SLICETEST_REPLAY_SECRET_1"]);
  expect(yaml).toContain("# - The body of POST /avatar wasn't text (a binary file?), so `body:` doesn't hold what was sent: replace it before replaying.");
});
