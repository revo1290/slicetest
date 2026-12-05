import { expect, test } from "vitest";
import { explainGrpc, explainHttp } from "../../src/stubs/explain.js";
import { compilePath } from "../../src/stubs/match.js";
import { RouteTable, routeLabel, type Route } from "../../src/stubs/routes.js";
import type { GrpcCall, RecordedCall } from "../../src/stubs/stub.js";

const route = (over: Partial<Route> = {}): Route => {
  const path = over.path ?? "/a";
  return { method: "GET", path, ...compilePath(path), match: {}, respond: {}, remaining: Infinity, delayMs: 0, hits: 0, ...over };
};
const call = (over: Partial<RecordedCall> = {}): RecordedCall => ({ method: "GET", path: "/a", query: new URLSearchParams(), headers: {}, body: "", json: undefined, params: {}, matched: false, ...over });
const table = (...routes: Route[]) => {
  const t = new RouteTable();
  routes.forEach((r) => t.add(r));
  return t;
};

test("the route registered last answers first, with the parameters its path captured", () => {
  const first = route({ path: "/users/:id", respond: { status: 200 } });
  const last = route({ path: "/users/:id", respond: { status: 404 } });
  const found = table(first, last).findHttp(call({ path: "/users/7" }));
  expect(found?.route).toBe(last);
  expect(found?.params).toEqual({ id: "7" });
});

test("a route is skipped for another method or once its answers are used up; * takes any method", () => {
  const any = route({ method: "*" });
  const post = route({ method: "POST" });
  expect(table(any, post).findHttp(call({ method: "GET" }))?.route).toBe(any);
  const t = table(route({ remaining: 1 }));
  const [only] = [...t];
  t.consume(only!);
  expect(only).toMatchObject({ remaining: 0, hits: 1 });
  expect(t.findHttp(call())).toBeUndefined();
});

test("a gRPC route is found by its method path and the conditions on the message", () => {
  const charge = route({ method: "POST", path: "/billing.v1.Billing/Charge", match: { json: { amount: 1 } } });
  const t = table(charge);
  expect(t.findGrpc(call({ method: "POST", path: "/billing.v1.Billing/Charge", json: { amount: 1 } }))).toBe(charge);
  expect(t.findGrpc(call({ method: "POST", path: "/billing.v1.Billing/Charge", json: { amount: 2 } }))).toBeUndefined();
});

test("unused lists the routes no call reached in registration order, without optional ones", () => {
  const a = route({ path: "/a" });
  const b = route({ path: "/b" });
  const c = route({ path: "/c", optional: true });
  const d = route({ path: "/d", label: "GraphQL Ping" });
  const t = table(a, b, c, d);
  expect(t.unused()).toEqual(["GET /a", "GET /b", "GraphQL Ping"]);
  t.consume(b);
  expect(t.unused()).toEqual(["GET /a", "GraphQL Ping"]);
});

test("describe shows each route's label, the kinds of conditions on it and how much of a limit is used", () => {
  const t = table(route({ path: "/a", remaining: 1 }), route({ method: "POST", path: "/pay", match: { json: {}, headers: {} } }), route({ label: "GraphQL Ping", match: { graphql: { operation: "Ping" } } }));
  expect(t.describe()).toEqual(["GraphQL Ping", "POST /pay + json/headers conditions", "GET /a (0/1 used)"]);
  expect(routeLabel({ method: "GET", path: /x/ })).toBe("GET /x/");
});

test("explain names the route the call came closest to and what differs", () => {
  const t = table(route({ method: "POST", path: "/v1/charges", match: { json: { amount: 100 } } }), route({ method: "POST", path: "/v1/refunds" }));
  expect(explainHttp(t, call({ method: "POST", path: "/v1/charges", json: { amount: "100" } }))).toBe('closest route POST /v1/charges: json.amount: expected 100, got "100"');
  expect(explainHttp(t, call({ method: "GET", path: "/v1/charges/" }))).toContain("closest route POST /v1/charges: method is GET, the route takes POST; path is /v1/charges/, the route is /v1/charges (trailing slash)");
  expect(explainHttp(new RouteTable(), call())).toBeUndefined();
});

test("explain says so when the nearest route has used up its answers, or would match now", () => {
  const spent = route({ remaining: 0, hits: 1 });
  expect(explainHttp(table(spent), call())).toBe("closest route GET /a: the route already answered its 1 call(s) (once() / times())");
  expect(explainHttp(table(route()), call())).toBe("closest route GET /a: matches now (registered after the call arrived?)");
  // A route that only ran out beats one that differs in method.
  expect(explainHttp(table(route({ remaining: 0, hits: 2 }), route({ method: "POST" })), call())).toBe("closest route GET /a: the route already answered its 2 call(s) (once() / times())");
});

test("explain for gRPC calls metadata what an HTTP call calls a header, and checks the route's method", () => {
  const key = "billing.v1.Billing/Charge";
  const g: GrpcCall = { method: key, messages: [], metadata: {}, problems: [], replyProblems: [] };
  const t = table(route({ method: "POST", path: `/${key}`, label: `gRPC ${key}`, match: { headers: { "x-key": "a" } } }));
  expect(explainGrpc(t, undefined, call({ method: "POST", path: `/${key}`, grpc: g }), g)).toBe(`closest route gRPC ${key}: metadata x-key: expected "a", got nothing`);
  const other: GrpcCall = { ...g, method: "billing.v1.Billing/Refund" };
  expect(explainGrpc(t, undefined, call({ method: "POST", path: "/billing.v1.Billing/Refund", grpc: other }), other)).toContain("method is billing.v1.Billing/Refund, the route is billing.v1.Billing/Charge");
});
