// schema/config.schema.json (for editors) and config.ts (for runs) must accept the same keys.
import { readFileSync } from "node:fs";
import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import {
  APP_KEYS, ATLAS_KEYS, AUTH_KEYS, BROWSER_KEYS, CONTAINER_KEYS, CONTAINER_READY_KEYS, DB_KEYS, GRPC_KEYS, HOOK_KEYS, HTTP_KEYS, MIGRATE_KEYS, NETWORK_KEYS, OPENAPI_KEYS, PROTO_KEYS,
  READY_KEYS, resolveOptions, STUB_KEYS, TOP_LEVEL_KEYS, type SlicetestOptions,
} from "../../src/config/config.js";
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
  const props = (nodes: Node[]) => nodes.map((n) => current(n.properties!).sort());
  for (const at of [p.app, p.services.additionalProperties]) {
    expect(props(at.properties.ready.oneOf).flat().sort()).toEqual([...READY_KEYS].sort());
    for (const hook of ["reset", "idle"]) expect(current(at.properties[hook].properties).sort()).toEqual([...HOOK_KEYS].sort());
  }
  expect(current(p.http.properties).sort()).toEqual([...HTTP_KEYS].sort());
  expect(current(p.openapi.oneOf[1].properties).sort()).toEqual([...OPENAPI_KEYS].sort());
  expect(current(p.auth.oneOf[1].properties).sort()).toEqual([...AUTH_KEYS].sort());
  expect(current(p.browser.properties).sort()).toEqual([...BROWSER_KEYS].sort());
  expect(props(p.db.oneOf[1].properties.migrate.oneOf)).toEqual(Object.values(MIGRATE_KEYS).map((keys) => [...keys].sort()));
  expect(current(p.db.oneOf[1].properties.migrate.oneOf[0].properties.atlas.properties).sort()).toEqual([...ATLAS_KEYS].sort());
  expect(current(p.containers.additionalProperties.properties.ready.properties).sort()).toEqual([...CONTAINER_READY_KEYS].sort());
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
browser: { url: "{{service.web}}", name: firefox, headless: false, screenshots: out/shots }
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
  expect(errors({ app: { command: "x" }, browser: { screenshots: false } })).toEqual([]);
  expect(errors({ app: { command: "x" }, browser: { screenshots: true } })).not.toEqual([]);
  expect(errors({ app: { command: "x" }, browser: { name: "chrome" } })).toContain("/browser/name must be equal to one of the allowed values");
  expect(errors({ app: { command: "x" }, browser: { url: "/web" } })).toContain('/browser/url must match pattern "^(https?://|\\{\\{)"');
});

/** Every object the schema describes, as `path {key, …}`: one entry per oneOf / anyOf variant (`*`: every entry of a list or a map). */
function objectShapes(node: Node = schema, at = ""): string[] {
  const shapes: string[] = [];
  if (node.properties) shapes.push(`${at || "(top level)"} {${Object.keys(node.properties).filter((k) => k !== "$schema").sort().join(", ")}}`);
  for (const [key, child] of Object.entries(node.properties ?? {})) shapes.push(...objectShapes(child, at ? `${at}.${key}` : key));
  const each = node.items ?? (typeof node.additionalProperties === "object" ? node.additionalProperties : undefined);
  if (each) shapes.push(...objectShapes(each, `${at}.*`));
  for (const variant of [...(node.oneOf ?? []), ...(node.anyOf ?? [])]) shapes.push(...objectShapes(variant, at));
  return [...new Set(shapes)];
}

// A key the schema doesn't list must stop a run too: an editor without the schema, or `slicetest()` in vitest.config.ts, shows nothing.
const X = { zzUnknown: 1 };
const app = { command: "x" };
const UNKNOWN_KEY_CASES: Record<string, [config: (x: object) => object, where: string]> = {
  "(top level) {app, auth, browser, containers, db, grpc, http, include, mail, network, offline, openapi, redact, services, strictStubs, stubs, timeout, workers}": [(x) => ({ app, ...x }), ""],
  "app {build, command, cwd, env, idle, ready, readyTimeout, reset, restart, scope}": [(x) => ({ app: { ...app, ...x } }), "app."],
  "app.ready {path}": [(x) => ({ app: { ...app, ready: { path: "/", ...x } } }), "app.ready."],
  "app.ready {log}": [(x) => ({ app: { ...app, ready: { log: "up", ...x } } }), "app.ready."],
  "app.ready {grpc}": [(x) => ({ app: { ...app, ready: { grpc: true, ...x } } }), "app.ready."],
  "app.reset {method, path, timeout}": [(x) => ({ app: { ...app, reset: { path: "/r", ...x } } }), "app.reset."],
  "app.idle {method, path, timeout}": [(x) => ({ app: { ...app, idle: { path: "/i", ...x } } }), "app.idle."],
  "db {acceptEula, engine, factory, ignoreChanges, image, keep, migrate, neon, queries, reuse, schemas, seed, server, url}": [(x) => ({ app, db: { ...x } }), "db."],
  "db.factory {epoch}": [(x) => ({ app, db: { factory: { ...x } } }), "db.factory."],
  "db.migrate {atlas}": [(x) => ({ app, db: { migrate: { atlas: { dir: "file://m" }, ...x } } }), "db.migrate."],
  "db.migrate.atlas {dir}": [(x) => ({ app, db: { migrate: { atlas: { dir: "file://m", ...x } } } }), "db.migrate.atlas."],
  "db.migrate {sql}": [(x) => ({ app, db: { migrate: { sql: "schema.sql", ...x } } }), "db.migrate."],
  "db.migrate {command, env, inputs}": [(x) => ({ app, db: { migrate: { command: "make migrate", ...x } } }), "db.migrate."],
  "stubs.* {autoReply, grpc, hosts, name, openapi, recordings, upstream}": [(x) => ({ app, stubs: [{ name: "s", ...x }] }), "stubs.s."],
  "stubs.*.grpc {include, proto}": [(x) => ({ app, stubs: [{ name: "s", grpc: { proto: "s.proto", ...x } }] }), "stubs.s.grpc."],
  "openapi {fromApp, minCoverage, report, spec}": [(x) => ({ app, openapi: { spec: "openapi.yaml", ...x } }), "openapi."],
  "http {follow, headers, query, timeout}": [(x) => ({ app, http: { ...x } }), "http."],
  "grpc {include, minCoverage, proto, separatePort}": [(x) => ({ app, grpc: { proto: "a.proto", ...x } }), "grpc."],
  "services.* {build, command, cwd, env, idle, ready, readyTimeout, reset, restart}": [(x) => ({ app, services: { w: { command: "w", ...x } } }), "services.w."],
  "services.*.ready {path}": [(x) => ({ app, services: { w: { command: "w", ready: { path: "/", ...x } } } }), "services.w.ready."],
  "services.*.ready {log}": [(x) => ({ app, services: { w: { command: "w", ready: { log: "up", ...x } } } }), "services.w.ready."],
  "services.*.ready {grpc}": [(x) => ({ app, services: { w: { command: "w", ready: { grpc: true, ...x } } } }), "services.w.ready."],
  "services.*.reset {method, path, timeout}": [(x) => ({ app, services: { w: { command: "w", reset: { path: "/r", ...x } } } }), "services.w.reset."],
  "services.*.idle {method, path, timeout}": [(x) => ({ app, services: { w: { command: "w", idle: { path: "/i", ...x } } } }), "services.w.idle."],
  "containers.* {command, env, image, port, ready, reset}": [(x) => ({ app, containers: { c: { image: "redis", port: 6379, ...x } } }), "containers.c."],
  "containers.*.ready {log}": [(x) => ({ app, containers: { c: { image: "redis", port: 6379, ready: { log: "Ready", ...x } } } }), "containers.c.ready."],
  "redact {columns, defaults, headers, keys, patterns}": [(x) => ({ app, redact: { ...x } }), "redact."],
  "network {ca, noProxy, proxy}": [(x) => ({ app, network: { ...x } }), "network."],
  "auth {audience, claims}": [(x) => ({ app, auth: { ...x } }), "auth."],
  "browser {headless, name, screenshots, url}": [(x) => ({ app, browser: { ...x } }), "browser."],
};

test("every object in the schema has a case below, so a new section can't skip the unknown-key check", () => {
  expect(Object.keys(UNKNOWN_KEY_CASES).sort()).toEqual(objectShapes().sort());
});

describe.each(Object.entries(UNKNOWN_KEY_CASES))("%s", (_, [config, where]) => {
  test("is accepted as written, by the schema and by a run", () => {
    expect(errors(config({}))).toEqual([]);
    expect(() => resolveOptions(config({}) as SlicetestOptions, "/")).not.toThrow();
  });
  test("rejects a key it doesn't list, in the schema and in a run", () => {
    expect(errors(config(X)).join("\n")).toMatch(/must NOT have additional properties|must match exactly one schema/);
    expect(() => resolveOptions(config(X) as SlicetestOptions, "/")).toThrow(`unknown key ${where}zzUnknown`);
  });
});

/** Every key path of the schema, dotted (`*`: every entry of a list or a map), through oneOf / anyOf. */
function keyPaths(node: Node = schema, at = ""): string[] {
  const paths = Object.entries(node.properties ?? {}).flatMap(([key, child]) => {
    const here = at ? `${at}.${key}` : key;
    return [here, ...keyPaths(child, here)];
  });
  const each = node.items ?? (typeof node.additionalProperties === "object" ? node.additionalProperties : undefined);
  if (each) paths.push(...keyPaths(each, `${at}.*`));
  for (const variant of [...(node.oneOf ?? []), ...(node.anyOf ?? [])]) paths.push(...keyPaths(variant, at));
  return [...new Set(paths)];
}

test("docs/configuration.md documents every key of the schema", () => {
  const doc = readFileSync(path.join(root, "docs/configuration.md"), "utf8");
  const reference = doc.slice(doc.indexOf("## Configuration reference"));
  // A row per option; a nested key may be named in its parent's row (`app.reset`: `{ path, method?, timeout? }`).
  const rows = new Map([...reference.matchAll(/^\| `([^`]+)` \|(.*)$/gm)].map(([, option, rest]) => [option!, rest!]));
  const undocumented = keyPaths().filter((p) => p !== "$schema" && !schemaAt(p)?.deprecated).filter((p) => {
    // A service takes the app's keys (pinned above), so `app.reset` documents `services.*.reset`.
    const segments = p.replace(/^services\.\*\./, "app.").split(".").filter((s) => s !== "*");
    const option = segments.join(".");
    if (rows.has(option) || [...rows.keys()].some((k) => k.startsWith(`${option}.`))) return false;
    for (let n = segments.length - 1; n > 0; n--) {
      const row = rows.get(segments.slice(0, n).join("."));
      if (row) return !new RegExp(`\\b${segments.at(-1)}\\b`).test(row);
    }
    return true;
  });
  expect(undocumented, "add a row to the table under \"Configuration reference\", or name the key in its parent's row").toEqual([]);
});

test("`npx slicetest --help` names every top-level key, and each section's keys, in its config summary", async () => {
  const { HELP } = await import("../../src/cli/help.js");
  const summary = HELP.slice(HELP.indexOf("\nConfig "));
  // An entry may go on over lines indented deeper than its key.
  const lines = new Map([...summary.matchAll(/^ {2}(\w+):\s+(.*(?:\n {3,}.*)*)$/gm)].map(([, key, rest]) => [key!, rest!]));
  expect([...lines.keys()].sort()).toEqual([...TOP_LEVEL_KEYS].sort());
  const sections = { app: APP_KEYS.filter((k) => k !== "baseEnv"), db: DB_KEYS, stubs: STUB_KEYS, containers: CONTAINER_KEYS, grpc: GRPC_KEYS, http: HTTP_KEYS, network: NETWORK_KEYS, redact: REDACT_KEYS, openapi: OPENAPI_KEYS, auth: AUTH_KEYS, browser: BROWSER_KEYS };
  for (const [section, keys] of Object.entries(sections)) {
    expect(keys.filter((k) => !new RegExp(`\\b${k}\\b`).test(lines.get(section)!)), `${section} keys missing from the --help config summary (src/cli/help.ts)`).toEqual([]);
  }
});
