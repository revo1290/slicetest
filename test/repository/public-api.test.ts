// Removing or renaming anything listed here breaks projects that upgrade: see docs/stability.md.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { OPTIONS, parseCliArgs } from "../../src/cli/cli-run.js";
import { APP_KEYS, BROWSER_KEYS, CONTAINER_KEYS, DB_KEYS, GRPC_KEYS, NETWORK_KEYS, PROTO_KEYS, STUB_KEYS, TOP_LEVEL_KEYS } from "../../src/config/config.js";
import { STEP_KINDS } from "../../src/scenario-yaml/step.js";
import { TOOLS } from "../../src/session/mcp.js";
import { repoRoot } from "../support/paths.js";

const RUNTIME = {
  ".": ["mask", "normalizeSql", "scenario", "signWebhook", "sse"],
  "./vitest": ["YAML_SCENARIOS", "loadConfigFile", "slicetest", "slicetestPlugin"],
  "./yaml": ["YamlScenarioError", "conditionSkips", "lookup", "parseScenarioFile", "scenarioTitle"],
  "./browser": ["scenario"],
} as const;

const TYPES = {
  ".": [
    "App", "AuthOptions", "ChangesOptions", "Changes", "ChaosOptions", "ContainerOptions", "Db", "Dependency", "GraphQLCall", "GraphQLRouteBuilder",
    "GrpcAnswer", "GrpcAppOptions", "GrpcCall", "GrpcCallOptions", "GrpcChaosOptions", "GrpcClient", "GrpcMatchOptions", "GrpcResponder", "GrpcResponse",
    "GrpcRouteBuilder", "GrpcStatus", "GrpcStatusName", "HmacScheme", "HttpClient", "HttpResponse", "Issuer", "Mail", "MailFilter", "Mailbox", "MaskOptions",
    "MatchOptions", "OrderedCall", "ProtoOptions", "Query", "QueryList", "RecordedCall", "RequestOptions", "Responder", "RouteBuilder", "Row", "RowsOptions",
    "ScenarioContext", "ScenarioOptions", "ServerSentEvent", "SlicetestOptions", "Stub", "StubResponse", "SubmitOptions", "TableChanges", "TokenOptions", "Trace",
    "UploadedFile", "WebhookOptions", "WebhookProvider", "Where",
  ],
  "./vitest": ["SlicetestOptions"],
  "./yaml": [
    "ChangeSpec", "ChangesStep", "ChaosStep", "CheckpointStep", "Conditions", "DbStep", "EnvCondition", "FilePart", "GrpcStep", "InsertStep", "LogStep", "MailStep",
    "MakeStep", "OrderStep", "ReceivedStep", "RequestStep", "SetStep", "SnapshotStep", "SqlStep", "Step", "StubStep", "SubmitStep", "UseStep", "YamlFile", "YamlScenario",
  ],
  "./browser": ["BrowserOptions", "BrowserScenarioContext", "OrderedCall", "ScenarioOptions"],
} as const;

// Every flag `slicetest --help` documents, with its short form where it has one.
const CLI_FLAGS = [
  "--config", "-c", "--watch", "-w", "--name", "-t", "--failed", "--tag", "--spec", "--out", "--port", "--stub", "--upstream", "--uncovered", "--force", "--run",
  "--update", "-u", "--reporter", "--output-file", "--shard", "--shuffle", "--seed", "--retry", "--repeats", "--bail", "--timeout", "--mutate", "--min-score", "--diagrams", "--report", "--code-quality", "--trace", "--sql", "--json",
  "--version", "-v", "--help", "-h",
] as const;
const BOOLEAN_FLAGS = new Set(["--watch", "-w", "--failed", "--mutate", "--uncovered", "--force", "--run", "--update", "-u", "--shuffle", "--json", "--version", "-v", "--help", "-h"]);

const REMOVED = (kind: string, entry: string, missing: string[]) =>
  `${kind} of "${entry}" no longer exported: ${missing.join(", ")}. Removing one is a breaking change: keep it (or deprecate it first, see docs/stability.md).`;
const ADDED = (kind: string, entry: string, extra: string[]) =>
  `${kind} of "${entry}" newly exported: ${extra.join(", ")}. Add them to test/repository/public-api.test.ts, with a CHANGELOG line, once they are meant to be public.`;

describe("runtime exports of the package entry points", () => {
  const modules = { ".": "../../src/index.js", "./vitest": "../../src/vitest.js", "./yaml": "../../src/yaml.js", "./browser": "../../src/browser.js" } as const;
  test.each(Object.entries(modules))("%s", async (entry, file) => {
    const names = Object.keys(await import(file)).sort();
    const expected = [...RUNTIME[entry as keyof typeof RUNTIME]].sort();
    expect(expected.filter((n) => !names.includes(n)), REMOVED("values", entry, expected.filter((n) => !names.includes(n)))).toEqual([]);
    expect(names.filter((n) => !expected.includes(n as never)), ADDED("values", entry, names.filter((n) => !expected.includes(n as never)))).toEqual([]);
  });
});

describe("type exports of the package entry points", () => {
  let out = "";
  let emit: ReturnType<typeof spawnSync>;
  beforeAll(async () => {
    out = await mkdtemp(path.join(os.tmpdir(), "slicetest-api-"));
    const tsc = path.join(repoRoot, "node_modules/typescript/bin/tsc");
    // Vitest 4 conflicts with the source types and tsc exits non-zero, but still emits declarations.
    emit = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", out], { cwd: repoRoot, encoding: "utf8" });
  }, 120_000);
  afterAll(() => rm(out, { recursive: true, force: true }));

  /** The names `export type { … }` and `export { …, type … }` lines of a declaration file give to the package. */
  const typeNames = async (file: string) => {
    const declaration = await readFile(file, "utf8");
    expect(declaration, `${path.basename(file)} must list its exports by name`).not.toMatch(/^export\s+(?:type\s+)?\*/m);
    const names: string[] = [];
    for (const [, kind, list] of declaration.matchAll(/^export (type )?\{([^}]*)\}/gm)) {
      for (const item of list!.split(",").map((s) => s.trim()).filter(Boolean)) {
        const typeOnly = !!kind || item.startsWith("type ");
        if (typeOnly) names.push(item.replace(/^type /, "").split(/\s+as\s+/).pop()!);
      }
    }
    return names.sort();
  };

  test.each([[".", "index.d.ts"], ["./vitest", "vitest.d.ts"], ["./yaml", "yaml.d.ts"], ["./browser", "browser.d.ts"]] as const)("%s", async (entry, file) => {
    const names = await typeNames(path.join(out, file)).catch((e: Error) => {
      throw new Error(`${e.message}\n${emit.stdout}${emit.stderr}`);
    });
    const expected = [...TYPES[entry]].sort();
    expect(expected.filter((n) => !names.includes(n)), REMOVED("types", entry, expected.filter((n) => !names.includes(n)))).toEqual([]);
    expect(names.filter((n) => !expected.includes(n as never)), ADDED("types", entry, names.filter((n) => !expected.includes(n as never)))).toEqual([]);
  });
});

test("the package's exports map keeps its four entry points", async () => {
  const manifest = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as { exports: Record<string, unknown>; bin: Record<string, string> };
  expect(Object.keys(manifest.exports).sort()).toEqual([".", "./browser", "./vitest", "./yaml"]);
  expect(manifest.bin).toEqual({ slicetest: "dist/cli.js" });
});

test("the CLI's flags are the pinned ones: none removed, none added unlisted", () => {
  const actual = Object.entries(OPTIONS).flatMap(([name, o]) => [`--${name}`, ...("short" in o ? [`-${o.short}`] : [])]).sort();
  const expected = [...CLI_FLAGS].sort();
  expect(expected.filter((f) => !actual.includes(f)), "CLI flags no longer accepted (docs/stability.md)").toEqual([]);
  expect(actual.filter((f) => !expected.includes(f as never)), "CLI flags added: list them in test/repository/public-api.test.ts, with a CHANGELOG line").toEqual([]);
});

test.each(CLI_FLAGS)("the CLI still accepts %s", (flag) => {
  const argv = BOOLEAN_FLAGS.has(flag) ? [flag] : [flag, "x"];
  expect(() => parseCliArgs(argv)).not.toThrow();
});

// A key a config or scenario file stops accepting turns a project's passing suite into a startup error.
const CONFIG_KEYS = {
  top: ["app", "auth", "browser", "containers", "db", "grpc", "http", "include", "mail", "network", "offline", "openapi", "redact", "services", "strictStubs", "stubs", "timeout", "workers"],
  // baseEnv is set by slicetest itself, but config.ts accepts it, so it is pinned with the rest.
  app: ["baseEnv", "build", "command", "cwd", "env", "idle", "ready", "readyTimeout", "reset", "restart", "scope"],
  db: ["acceptEula", "engine", "factory", "ignoreChanges", "image", "keep", "migrate", "neon", "queries", "reuse", "schemas", "seed", "server", "url"],
  stub: ["autoReply", "grpc", "hosts", "name", "openapi", "recordings", "upstream"],
  container: ["command", "env", "image", "port", "ready", "reset"],
  proto: ["include", "proto"],
  grpc: ["include", "minCoverage", "proto", "separatePort"],
  network: ["ca", "noProxy", "proxy"],
  browser: ["headless", "name", "screenshots", "url"],
} as const;

test.each([
  ["top-level", TOP_LEVEL_KEYS, CONFIG_KEYS.top],
  ["app and services", APP_KEYS, CONFIG_KEYS.app],
  ["db", DB_KEYS, CONFIG_KEYS.db],
  ["stubs", STUB_KEYS, CONFIG_KEYS.stub],
  ["containers", CONTAINER_KEYS, CONFIG_KEYS.container],
  ["stub grpc", PROTO_KEYS, CONFIG_KEYS.proto],
  ["grpc", GRPC_KEYS, CONFIG_KEYS.grpc],
  ["network", NETWORK_KEYS, CONFIG_KEYS.network],
  ["browser", BROWSER_KEYS, CONFIG_KEYS.browser],
] as const)("the %s config keys are the pinned ones: none removed, none added unlisted", (_, actual, pinned) => {
  const have = actual as readonly string[];
  const missing = pinned.filter((k) => !have.includes(k));
  expect(missing, `config keys no longer accepted: ${missing.join(", ")}. Removing one is a breaking change (docs/stability.md).`).toEqual([]);
  const added = have.filter((k) => !(pinned as readonly string[]).includes(k));
  expect(added, `config keys added: ${added.join(", ")}. List them here, in schema/config.schema.json, the README and the CHANGELOG.`).toEqual([]);
});

test("the YAML step kinds are the pinned ones: none removed, none added unlisted", () => {
  const pinned = ["changes", "chaos", "checkpoint", "db", "grpc", "insert", "log", "mail", "make", "order", "received", "request", "set", "snapshot", "sql", "stub", "submit", "use"];
  const have = STEP_KINDS as readonly string[];
  const missing = pinned.filter((k) => !have.includes(k));
  expect(missing, `step kinds no longer accepted: ${missing.join(", ")}. Removing one is a breaking change (docs/stability.md).`).toEqual([]);
  const added = have.filter((k) => !pinned.includes(k));
  expect(added, `step kinds added: ${added.join(", ")}. List them here, in schema/scenario.schema.json, the README and the CHANGELOG.`).toEqual([]);
});

test("the MCP tools are the pinned ones, with the pinned arguments", () => {
  const pinned: Record<string, { args: string[]; required: string[] }> = {
    session_start: { args: [], required: [] },
    session_request: { args: ["auth", "body", "form", "format", "headers", "json", "method", "path"], required: ["method", "path"] },
    session_stub: { args: ["body", "headers", "method", "name", "path", "status", "times"], required: ["method", "name", "path"] },
    session_make: { args: ["count", "rows", "table"], required: ["table"] },
    session_db: { args: ["limit", "sql", "table", "where"], required: [] },
    session_reset: { args: [], required: [] },
    session_save: { args: ["force", "name", "out"], required: ["name"] },
    session_status: { args: [], required: [] },
    session_stop: { args: [], required: [] },
  };
  expect(TOOLS.map((t) => t.name).filter((n) => !(n in pinned)), "MCP tools added: list them here, with a CHANGELOG line").toEqual([]);
  for (const [name, { args, required }] of Object.entries(pinned)) {
    const tool = TOOLS.find((t) => t.name === name);
    expect(tool, `MCP tool ${name} is gone: agents that call it break (docs/stability.md)`).toBeDefined();
    const have = Object.keys(tool!.inputSchema.properties);
    expect(args.filter((a) => !have.includes(a)), `${name} lost arguments`).toEqual([]);
    expect(have.filter((a) => !args.includes(a)), `${name} has new arguments: list them here, with a CHANGELOG line`).toEqual([]);
    // A newly required argument breaks callers that don't send it.
    expect((tool!.inputSchema.required ?? []).filter((a) => !required.includes(a)), `${name} has newly required arguments`).toEqual([]);
  }
});
