import { afterEach, expect, test } from "vitest";
import { OpenApiSpec } from "../../src/protocols/openapi.js";
import type { ProtoSchema } from "../../src/protocols/grpc.js";
import { StubChecks, type Specs } from "../../src/runner/stub-checks.js";
import { Stub, type RecordedCall } from "../../src/stubs/stub.js";

const started: Stub[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((s) => s.close()));
});

async function payments() {
  const stub = await Stub.start("payments");
  started.push(stub);
  return stub;
}
const post = (stub: Stub, path: string, body: unknown) => fetch(`${stub.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const checks = (stub: Stub, specs: Partial<Specs> = {}) => new StubChecks(new Map([[stub.name, stub]]), { stubs: new Map(), ...specs }, new Map());

const chargesSpec = OpenApiSpec.parse(
  JSON.stringify({
    openapi: "3.0.3",
    paths: {
      "/v1/charges": {
        post: {
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["amount"], properties: { amount: { type: "integer" } } } } } },
          responses: { "201": { description: "", content: { "application/json": { schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } } } } } },
        },
      },
    },
  }),
  "charges.json",
);

test("a call no route answered is listed with the closest route and every registered one", async () => {
  const stub = await payments();
  stub.on("POST", "/v1/refunds").reply(200);
  await post(stub, "/v1/charges", { amount: 1 });
  expect(checks(stub).unmatched()).toEqual(["  payments: POST /v1/charges", "    closest route POST /v1/refunds: path is /v1/charges, the route is /v1/refunds", "    registered on payments: POST /v1/refunds"]);
});

test("routes nobody called are listed, except optional ones", async () => {
  const stub = await payments();
  stub.on("POST", "/v1/refunds").reply(200);
  stub.on("GET", "/v1/ping").optional().reply(200);
  stub.on("GET", "/v1/ok").reply(200);
  await fetch(`${stub.url}/v1/ok`);
  expect(checks(stub).unusedRoutes()).toEqual(["  payments: POST /v1/refunds"]);
});

test("a reply that threw is listed with where it threw when asked, and only the new ones with `since`", async () => {
  const stub = await payments();
  stub.on("GET", "/boom").reply(() => {
    throw new Error("kaboom");
  });
  expect((await fetch(`${stub.url}/boom`)).status).toBe(500);
  const c = checks(stub);
  expect(c.handlerErrors()).toEqual(["  payments: GET /boom: kaboom"]);
  expect(c.handlerErrors({ location: true })[0]).toMatch(/^ {2}payments: GET \/boom: kaboom\n {4}at .*stub-checks\.test\.ts/);
  expect(c.handlerErrors({ since: new Map([["payments", 1]]) })).toEqual([]);
});

test("a stub's traffic is checked against its spec: the app's request and the stub's reply", async () => {
  const stub = await payments();
  stub.on("POST", "/v1/charges").reply(201, { id: "ch_1" });
  const c = checks(stub, { stubs: new Map([["payments", chargesSpec]]) });
  await post(stub, "/v1/charges", { amount: 100 });
  expect(c.stubContract()).toEqual([]);
  stub.reset();
  stub.on("POST", "/v1/charges").reply(201, {});
  await post(stub, "/v1/charges", { amount: "100" });
  const problems = c.stubContract();
  expect(problems).toHaveLength(2);
  expect(problems[0]).toMatch(/^app → payments: .*amount/);
  expect(problems[1]).toMatch(/^stub payments reply \(the real service wouldn't answer this way\): .*id/);
});

test("a call that fails to be checked is reported as such instead of throwing", () => {
  const stub = {} as Stub;
  const broken = {
    file: "charges.json",
    checkRequest() {
      throw new Error("bad $ref");
    },
  } as unknown as OpenApiSpec;
  const call = { method: "GET", path: "/x", headers: {}, body: "", json: undefined, query: new URLSearchParams(), matched: true } as RecordedCall;
  expect(checks(stub).callProblems("payments", broken, call)).toEqual(["app → payments: GET /x: couldn't check against charges.json: bad $ref"]);
  expect(checks(stub).callProblems("payments", broken, { ...call, matched: false })).toEqual([]);
});

test("the checks name what the traffic is held to: OpenAPI, .proto files or both", async () => {
  const stub = await payments();
  const grpcApp = {} as ProtoSchema;
  expect(checks(stub, { app: chargesSpec }).contractNames()).toBe("the OpenAPI spec");
  expect(checks(stub, { app: chargesSpec }).contractLabel()).toBe("OpenAPI mismatches");
  expect(checks(stub, { grpcApp }).contractNames()).toBe("the .proto files");
  expect(checks(stub, { grpcApp }).contractLabel()).toBe(".proto mismatches");
  expect(checks(stub, { app: chargesSpec, grpcApp }).contractNames()).toBe("the OpenAPI spec / .proto files");
  expect(checks(stub, { app: chargesSpec, grpcApp }).contractLabel()).toBe("OpenAPI / .proto mismatches");
});
