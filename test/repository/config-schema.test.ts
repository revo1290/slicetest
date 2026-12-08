// schema/config.schema.json (for editors) and config.ts (for runs) must accept the same keys.
import { readFileSync } from "node:fs";
import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { APP_KEYS, CONTAINER_KEYS, DB_KEYS, GRPC_KEYS, NETWORK_KEYS, PROTO_KEYS, STUB_KEYS, TOP_LEVEL_KEYS } from "../../src/config/config.js";
import { RENAMED_KEYS } from "../../src/config/renamed-keys.js";
import { REDACT_KEYS } from "../../src/reporting/redact.js";
import { repoRoot } from "../support/paths.js";

const root = repoRoot;
const schema = JSON.parse(readFileSync(path.join(root, "schema/config.schema.json"), "utf8"));
const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
const errors = (config: unknown) => (validate(config) ? [] : validate.errors!.map((e) => `${e.instancePath} ${e.message}`));

type Node = { properties?: Record<string, Node>; items?: Node; additionalProperties?: Node | boolean; oneOf?: Node[]; anyOf?: Node[]; deprecated?: boolean };

/** The schema node of a dotted config path (`*`: every entry of a list or a map), through oneOf / anyOf. */
function schemaAt(path: string): Node | undefined {
  const step = (node: Node | undefined, key: string): Node | undefined => {
    if (!node) return undefined;
    const direct = key === "*" ? (node.items ?? (typeof node.additionalProperties === "object" ? node.additionalProperties : undefined)) : node.properties?.[key];
    return direct ?? [...(node.oneOf ?? []), ...(node.anyOf ?? [])].map((n) => step(n, key)).find(Boolean);
  };
  return path.split(".").reduce<Node | undefined>(step, schema);
}

/** The current keys of a section: a renamed key stays in the schema, marked deprecated, until it is removed. */
const current = (props: Record<string, Node>) => Object.keys(props).filter((k) => !props[k]!.deprecated);

test("a renamed key stays in the schema, marked deprecated, next to its new name", () => {
  for (const r of RENAMED_KEYS) {
    expect(schemaAt(r.from)?.deprecated, `${r.from} in schema/config.schema.json, with "deprecated": true`).toBe(true);
    expect(schemaAt(r.to), r.to).toBeDefined();
  }
  expect(schemaAt("stubs.*.openapi")).toBeDefined();
  expect(schemaAt("db.nope")).toBeUndefined();
});

test("the schema lists the keys config.ts accepts", () => {
  const p = schema.properties;
  expect(current(p).filter((k) => k !== "$schema").sort()).toEqual([...TOP_LEVEL_KEYS].sort());
  // baseEnv is set by slicetest itself, not written in a config.
  expect(current(p.app.properties).sort()).toEqual(APP_KEYS.filter((k) => k !== "baseEnv").sort());
  expect(current(p.services.additionalProperties.properties).sort()).toEqual(APP_KEYS.filter((k) => k !== "baseEnv" && k !== "scope").sort());
  expect(current(p.db.oneOf[1].properties).sort()).toEqual([...DB_KEYS].sort());
  expect(current(p.stubs.items.oneOf[1].properties).sort()).toEqual([...STUB_KEYS].sort());
  expect(current(p.containers.additionalProperties.properties).sort()).toEqual([...CONTAINER_KEYS].sort());
  expect(current(p.stubs.items.oneOf[1].properties.grpc.properties).sort()).toEqual([...PROTO_KEYS].sort());
  expect(current(p.grpc.properties).sort()).toEqual([...GRPC_KEYS].sort());
  expect(current(p.network.properties).sort()).toEqual([...NETWORK_KEYS].sort());
  expect(current(p.redact.oneOf[1].properties).sort()).toEqual([...REDACT_KEYS].sort());
});

test.each(["examples/slicetest.config.yaml", "examples/slicetest.spring.config.yaml"])("%s matches the schema", (file) => {
  expect(errors(parse(readFileSync(path.join(root, file), "utf8")))).toEqual([]);
});

test("a full config matches, and a misspelt or mistyped key doesn't", () => {
  const full = parse(`
$schema: https://unpkg.com/slicetest/schema/config.schema.json
app:
  command: node server.js
  build: npm run build
  cwd: .
  env: { PORT: "{{app.port}}", DEBUG: true, WORKERS: 2 }
  ready: { log: listening }
  readyTimeout: 60000
  scope: worker
  restart: scenario
  reset: { path: /__test/reset, method: post, timeout: 1000 }
  idle: { path: /__test/idle }
db:
  engine: postgres
  migrate: { command: npx prisma migrate deploy, inputs: [prisma/migrations], env: { X: "{{db.url}}" } }
  seed: [a.sql, b.sql]
  ignoreChanges: [updated_at, sessions.*]
  queries: true
stubs: [slack, { name: github, openapi: gh.yaml, autoReply: true, hosts: [api.github.com] }, { name: stripe, upstream: https://api.stripe.com }, { name: billing, grpc: { proto: [billing.proto], include: [protos] }, autoReply: true, upstream: https://billing.example.com, recordings: rec, hosts: [billing.internal] }]
services: { worker: { command: node worker.js, ready: { log: up }, restart: scenario }, rpc: { command: ./rpc, ready: { grpc: true } } }
containers: { cache: { image: redis:7, port: 6379, reset: [redis-cli, FLUSHALL] } }
openapi: { spec: openapi.yaml, minCoverage: 80 }
http: { headers: { accept: application/json }, timeout: 5000, follow: true }
grpc: { proto: protos/orders.proto, include: [protos], separatePort: true, minCoverage: 50 }
mail: true
offline: true
redact: { keys: [pin], headers: [x-internal], columns: [users.email, "*.ssn"], patterns: ['sk_[a-z]+'], defaults: true }
network: { proxy: "http://user:pw@proxy.corp:8080", noProxy: [.corp.example, 10.0.0.0/8], ca: [certs/corp-root.pem] }
strictStubs: true
workers: 2
timeout: 20000
auth: { audience: api }
include: [scenarios/**/*.scenario.yaml]
`);
  expect(errors(full)).toEqual([]);
  expect(errors({ app: { command: "x" }, db: false })).toEqual([]);
  expect(errors({ app: { command: "x" }, stub: ["a"] })).toContain(" must NOT have additional properties");
  expect(errors({ app: { command: "x", readyTimeout: "30s" } })).toContain("/app/readyTimeout must be number");
  expect(errors({ app: { command: "x", env: { A: null } } })).toContain("/app/env/A must be string,number,boolean");
  expect(errors({ app: { command: "x", ready: { grpc: true } }, grpc: { proto: "a.proto" } })).toEqual([]);
  expect(errors({ app: { command: "x", ready: { grpc: false } } })).not.toEqual([]);
  expect(errors({ app: { command: "x" }, grpc: { include: ["p"] } })).toContain("/grpc must have required property 'proto'");
  expect(errors({ app: { command: "x" }, stubs: [{ name: "b", grpc: { proto: "a.proto", imports: [] } }] })).toContain("/stubs/0/grpc must NOT have additional properties");
  expect(errors({ app: { command: "x" }, stubs: [{ name: "b", openapi: "a.yaml", grpc: { proto: "a.proto" } }] })).not.toEqual([]);
  expect(errors({ app: { command: "x" }, timeout: 0 })).toContain("/timeout must be >= 1");
  expect(errors({ app: { command: "x" }, timeout: "30s" })).toContain("/timeout must be integer");
  expect(errors({ app: { command: "x" }, network: { proxy: false } })).toEqual([]);
  expect(errors({ app: { command: "x" }, network: { proxy: "socks5://p:1080" } })).toContain("/network/proxy must match pattern \"^https?://[^/]\"");
  expect(errors({ app: { command: "x" }, network: { ca: "corp.pem" } })).toContain("/network/ca must be array");
});
